// The input term of the LSTM depends only on the token. Produce the
// complete 1025 x 320 x 4 table on the device before the first request.
struct EncoderInput {
    embeddings:array<vec4f,82000>,
    inputWeights:array<vec4f,102400>,
    bias:array<vec4f,320>,
}
struct DecoderWeights {
    recurrent:array<vec4f,102400>,
    predictor:array<vec4f,25600>,
    predictorBias:array<vec4f,80>,
    output:array<vec4f,81920>,
    outputBias:array<vec4f,256>,
    blank:array<vec4f,80>,
    blankBias:vec4f,
}
struct PredictorState {
    hidden:array<f32,320>,
    cell:array<f32,320>,
    projected:array<vec4f,80>,
    prefix:u32,
}

@group(0) @binding(0) var<storage,read> coefficients:DecoderWeights;
@group(0) @binding(1) var<storage,read> encoded:array<V>;
@group(0) @binding(2) var<storage,read_write> history:PredictorState;
@group(0) @binding(3) var<storage,read> ranges:array<vec4u>;
@group(0) @binding(4) var<storage,read_write> emitted:array<u32>;
@group(0) @binding(5) var<storage,read_write> embedded:array<vec4f>;
@group(0) @binding(6) var<storage,read> inputs:EncoderInput;
@group(0) @binding(7) var<storage,read> hints:array<u32>;

@compute @workgroup_size(64)
fn embed(@builtin(global_invocation_id) id:vec3u){
    if id.x>=320 || id.y>1024{return;}
    var val=inputs.bias[id.x];
    if id.y<1024{
        for(var i=0u;i<80;i++){
            let e=inputs.embeddings[id.y*80+i];
            let base=i*1280+id.x;
            val=fma(inputs.inputWeights[base],vec4f(e.x),val);
            val=fma(inputs.inputWeights[base+320],vec4f(e.y),val);
            val=fma(inputs.inputWeights[base+640],vec4f(e.z),val);
            val=fma(inputs.inputWeights[base+960],vec4f(e.w),val);
        }
    }
    embedded[id.y*320+id.x]=val;
}

// A single workgroup owns the state for a whole utterance. Only emitted
// token IDs and their frame positions cross the device boundary.
var<workgroup> h:array<f32,320>;
var<workgroup> c:array<f32,320>;
var<workgroup> projection:array<vec4f,80>;
var<workgroup> joint:array<vec4f,80>;
var<workgroup> bestScore:array<f32,256>;
var<workgroup> bestLabel:array<u32,256>;
var<workgroup> otherScore:array<f32,256>;
var<workgroup> otherLabel:array<u32,256>;
var<workgroup> blankScore:f32;
var<workgroup> winner:u32;
var<workgroup> alternate:u32;
var<workgroup> spelling:u32;

fn findHint(state:u32,id:u32)->u32{
    var lo=hints[state];
    var hi=hints[state+1];
    while lo<hi {
        let mid=(lo+hi)/2;
        let key=hints[mid]&1023u;
        if key==id{return hints[mid]>>10;}
        if key<id{lo=mid+1;}else{hi=mid;}
    }
    return 0;
}

fn transition(id:u32)->u32{
    let entry=findHint(spelling,id);
    if entry==0 && spelling!=0{return findHint(0,id);}
    return entry;
}

fn advance(token:u32,lane:u32){
    const steps=(320+LANES-1)/LANES;
    var update:array<vec2f,steps>;
    for(var j=0u;j<steps;j++){
        let i=lane+j*LANES;
        if i<320{
            var gates=embedded[token*320+i];
            if token!=1024{
                for(var k=0u;k<320;k++){
                    gates=fma(vec4f(h[k]),coefficients.recurrent[k*320+i],gates);
                }
            }
            let act=1./(1.+exp(-gates.xyw));
            let cell=c[i]*act.y+act.x*tanh(gates.z);
            update[j]=vec2f(cell,tanh(cell)*act.z);
        }
    }
    workgroupBarrier();
    for(var j=0u;j<steps;j++){
        let k=lane+j*LANES;
        if k<320 {
            c[k]=update[j].x;
            h[k]=update[j].y;
        }
    }
    workgroupBarrier();
    if lane<80{
        var sum=coefficients.predictorBias[lane];
        for(var k=0u;k<320;k++){
            sum=fma(vec4f(h[k]),coefficients.predictor[k*80+lane],sum);
        }
        projection[lane]=sum;
    }
    workgroupBarrier();
}

fn scoreLabels(lane:u32){
    var y=coefficients.outputBias[lane];
    for(var j=0u;j<80;j++){
        let x=joint[j];
        let at=j*1024+lane;
        y=fma(x.xxxx,coefficients.output[at],y);
        y=fma(x.yyyy,coefficients.output[at+256],y);
        y=fma(x.zzzz,coefficients.output[at+512],y);
        y=fma(x.wwww,coefficients.output[at+768],y);
    }
    // Keep two distinct lexical readings. A blank only advances the
    // acoustic clock, so it must not become a spelling suggestion.
    let top=max(max(y.x,y.y),max(y.z,y.w));
    let index=select(select(select(3u,2u,top==y.z),1u,top==y.y),0u,top==y.x);
    y[index]=-1e30;
    let second=max(max(y.x,y.y),max(y.z,y.w));
    bestScore[lane]=top;
    bestLabel[lane]=lane*4+index;
    otherScore[lane]=second;
    otherLabel[lane]=lane*4+select(select(select(3u,2u,second==y.z),1u,second==y.y),0u,second==y.x);
}

fn scoreBlank()->f32{
    var result=coefficients.blankBias.x;
    for(var i=0u;i<80;i++){
        result+=dot(joint[i],coefficients.blank[i]);
    }
    return result;
}

fn pick(base:u32,lane:u32)->u32{
    if lane<80{
        joint[lane]=max(vec4f(encoded[base+lane])+projection[lane],vec4f(0.));
    }
    workgroupBarrier();
    // Four labels per lane. Lane 256, where present, scores the blank
    // concurrently, keeping its original dot-product order.
    if lane<256 {scoreLabels(lane);}
    else if lane==256 {blankScore=scoreBlank();}
    workgroupBarrier();
    for(var round=0u;round<2;round++){
        let width=select(16u,1u,round==1);
        if lane<width {
            var hi=bestScore[lane];
            var lo=otherScore[lane];
            var first=bestLabel[lane];
            var next=otherLabel[lane];
            for(var j=lane+width;j<width*16;j+=width){
                let v=bestScore[j];
                let id=bestLabel[j];
                if v>hi || (v==hi && id<first){
                    lo=hi;next=first;
                    hi=v;first=id;
                } else if v>lo {
                    lo=v;next=id;
                }
                if otherScore[j]>lo {
                    lo=otherScore[j];next=otherLabel[j];
                }
            }
            bestScore[lane]=hi;
            otherScore[lane]=lo;
            bestLabel[lane]=first;
            otherLabel[lane]=next;
        }
        workgroupBarrier();
    }
    if lane==0 {
        var blank=blankScore;
        if LANES==256 {blank=scoreBlank();}
        winner=select(1024u,bestLabel[0],bestScore[0]>=blank);
        let margin=u32(clamp(round((bestScore[0]-otherScore[0])*8.),0.,127.));
        alternate=otherLabel[0]|(margin<<10);
        if winner!=1024 && hints[0]!=0{
            var path=transition(winner);
            let alt=transition(otherLabel[0]);
            if f32(alt>>14)-f32(path>>14)>(bestScore[0]-otherScore[0])*32.{
                alternate=winner;
                winner=otherLabel[0];
                path=alt;
            }
            spelling=path&16383u;
        }
    }
    return workgroupUniformLoad(&winner);
}

@compute @workgroup_size(LANES)
fn predict(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lane:u32){
    let range=ranges[wg.x];
    let start=range.x;
    let stop=range.y;
    let keepFrom=range.z;
    let mode=range.w;
    if mode==1 {
        if lane==0{spelling=history.prefix;}
        for(var i=lane;i<320;i+=LANES){
            c[i]=history.cell[i];
            h[i]=history.hidden[i];
        }
        if lane<80{projection[lane]=history.projected[lane];}
        workgroupBarrier();
    }else{
        advance(1024u,lane);
    }
    // One length field per stream, plus ten label slots per kept frame.
    let dest=wg.x+20u*(keepFrom-ranges[0].z);
    var count=0u;
    for(var t=start;t<stop;t++){
        let base=t*80;
        for(var repeat=0;repeat<10;repeat++){
            let token=pick(base,lane);
            if token==1024 {break;}
            if t>=keepFrom && lane==0 {
                emitted[dest+1+2*count]=((t-keepFrom)<<10u)|token;
                emitted[dest+2+2*count]=alternate;
                count++;
            }
            advance(token,lane);
        }
    }
    if lane==0{emitted[dest]=count;}
    if mode!=0{
        if lane==0{history.prefix=spelling;}
        for(var i=lane;i<320;i+=LANES){
            history.cell[i]=c[i];
            history.hidden[i]=h[i];
        }
        if lane<80{history.projected[lane]=projection[lane];}
    }
}
