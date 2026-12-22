// Pointers into the arena are expressed in scalar elements. Buffers are
// shared by a batch of independently masked acoustic windows.
struct Params {
    x:u32, dst:u32, rows:u32, cols:u32, k:u32, bias:u32, res:u32, mode:u32,
    time:u32, batch:u32, ds:u32, extra:u32, y:u32, z:u32, group:u32, tag:u32,
}
@group(0) @binding(0) var<storage, read_write> mem:array<V>;
@group(0) @binding(1) var<storage, read> matrix:array<V>;
@group(0) @binding(2) var<storage, read> params:array<vec4f>;
@group(0) @binding(3) var<storage, read> lens:array<u32>;
@group(0) @binding(4) var<uniform> p:Params;
@group(0) @binding(5) var<storage, read> integers:array<vec4u>;

fn param(i:u32)->f32{return params[i/4][i%4];}
fn coeff(i:u32)->vec4f{return params[i/4];}
fn read4(i:u32)->vec4f{return vec4f(mem[i/4]);}
fn value(i:u32)->f32{return f32(mem[i/4][i%4]);}
fn put(i:u32,v:vec4f){mem[i/4]=V(v);}
fn sigmoid(v:vec4f)->vec4f{return 1.0/(1.0+exp(-v));}
fn silu(v:vec4f)->vec4f{return v*sigmoid(v);}
fn lengthAt(b:u32,d:u32)->u32{return (lens[b]+d-1u)/d;}

// The first 3x3 convolution has two past frames and one frequency bin
// on each side. Padded rows remain zero through every frontend stride.
@compute @workgroup_size(128)
fn conv1(@builtin(global_invocation_id) id:vec3u) {
    let size=p.rows*16/p.batch;
    if id.x*4>=size{return;}
    let i=id.x*4+id.y*size;
    let c=i%16;
    let f=i/16%64;
    let t=i/1024;
    let b=t/p.time;
    let local=t%p.time;
    var v=vec4f(0.);
    if local<lens[b]{
        v=coeff(p.bias+c);
        for(var j=0u;j<3;j++){
            if local+j<2 {continue;}
            let off=p.x+(t+j-2)*64+f;
            let w=p.extra+48*j+c;
            if f>0 {v=fma(vec4f(value(off-1)),coeff(w),v);}
            v=fma(vec4f(value(off)),coeff(w+16),v);
            if f<63 {v=fma(vec4f(value(off+1)),coeff(w+32),v);}
        }
        v=silu(v);
    }
    put(p.dst+i,v);
}

// Materialize only the bounded batch of patches consumed by one stride.
@compute @workgroup_size(128)
fn patches(@builtin(global_invocation_id) id:vec3u) {
    let size=p.rows*p.cols/p.batch;
    if id.x*4>=size{return;}
    let i=id.x*4+id.y*size;
    let row=i/p.cols;
    let tap=(i%p.cols)/p.k;
    let channel=i%p.k;
    let f=(row%p.extra)*2+tap%3;
    let t=row/p.extra;
    let at=(t%p.time)*2+tap/3;
    let b=t/p.time;
    let height=2*p.time;
    var v=V(0.);
    if at>0 && at<=height && at<=lengthAt(b,p.ds){
        v=mem[(p.x+((b*height+at-1)*p.y+f)*p.k+channel)/4];
    }
    mem[(p.dst+i)/4]=v;
}

@compute @workgroup_size(128)
fn frontDepth(@builtin(global_invocation_id) id:vec3u){
    let i=id.x*4;
    if i>=p.rows*64{return;}
    let c=i%64;
    let f=i/64%15;
    let t=i/960;
    var v=coeff(p.bias+c);
    for(var j=0u;j<3;j++){
        if t%p.time+j<2 {continue;}
        let off=p.x+(t+j-2)*960+f*64+c;
        let w=p.extra+192*j+c;
        if f>0 {v=fma(read4(off-64),coeff(w),v);}
        v=fma(read4(off),coeff(w+64),v);
        if f<14 {v=fma(read4(off+64),coeff(w+128),v);}
    }
    put(p.dst+i,v);
}

@compute @workgroup_size(128)
fn stage(@builtin(global_invocation_id) id:vec3u){
    let i=id.x*4;
    if i>=p.rows*p.cols{return;}
    let v=read4(p.x+i);
    put(p.dst+i,v*param(p.bias));
    put(p.y+i,v*param(p.extra));
}

@compute @workgroup_size(128)
fn maskRows(@builtin(global_invocation_id) id:vec3u){
    let i=id.x*4;
    if i>=p.rows*p.cols{return;}
    let r=i/p.cols;
    if r%p.time>=lengthAt(r/p.time,4u){mem[(p.x+i)/4]=V(0.);}
}

var<workgroup> reduction:array<f32,128>;
fn reduceSum(l:u32, v:f32)->f32{
    reduction[l]=v;
    workgroupBarrier();
    for(var n=64u;n>0;n>>=1u){
        if l<n {reduction[l]+=reduction[l+n];}
        workgroupBarrier();
    }
    return reduction[0];
}

@compute @workgroup_size(128)
fn rms(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lane:u32){
    let base=wg.x*p.cols;
    var ss=0.;
    var v:array<vec4f,2>;
    for(var j=0u;j<2;j++){
        let c=lane*4+j*512;
        if c<p.cols {
            let i=base+c;
            var x=read4(p.x+i);
            if p.mode==1 {
                let r=read4(p.res+i);
                x=r+0.25*(x-r);
            }
            ss+=dot(x,x);
            v[j]=x;
        }
    }
    let eps=select(1e-6,param(p.bias+1)*param(p.bias+1),p.mode==2);
    let inv=inverseSqrt(reduceSum(lane,ss)/f32(p.cols)+eps);
    for(var j=0u;j<2;j++){
        let c=lane*4+j*512;
        if c<p.cols {
            let i=base+c;
            var scale=coeff(p.bias+c);
            if p.mode==2 {scale=vec4f(param(p.bias));}
            let norm=v[j]*inv*scale;
            put(p.dst+i,norm);
            if p.mode==1{put(p.y+i,read4(p.y+i)+norm*param(p.extra));}
        }
    }
}

// Q and K use consecutive even/odd rotary pairs. The value projection
// sees the result of the first FFN, unlike Q and K.
@compute @workgroup_size(128)
fn rotary(@builtin(global_invocation_id) id:vec3u){
    let i=id.x*4;
    if i>=p.rows*p.cols{return;}
    let t=i/p.cols%p.time;
    let cs=coeff(p.extra+t*32+i%32);
    let q=read4(p.x+i);
    let rot=q*cs.xxzz+q.yxwz*cs.yyww*vec4f(-1.,1.,-1.,1.);
    let headWidth=p.cols/2;
    let c=i%headWidth;
    let stream=(i/p.cols/p.time)*(headWidth/32)+c/32;
    if i%p.cols<headWidth {
        put(p.x+i,rot);
        let j=p.y+i+(i/p.cols)*(p.cols/2);
        // V is consumed by eight lanes across channels, K by one lane
        // per frame. Both reads now span adjacent words in device memory.
        put(p.res+(stream*p.time+t)*32+c%32,read4(j)*sigmoid(read4(j+headWidth)));
    }else{
        put(p.z+stream*p.time*32+(c%32)*p.time+t*4,rot);
    }
}

// Two adjacent queries reuse K and V. Keep the softmax and reduction
// order independent for the two rows, including an odd final frame.
var<workgroup> dots:array<vec2f,640>;
var<workgroup> sums:array<vec2f,128>;
var<workgroup> partial:array<vec4f,256>;
@compute @workgroup_size(128)
fn attend(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lane:u32){
    let b=wg.z;
    let n=lengthAt(b,p.ds);
    let t=wg.x*2;
    let row=b*p.time+t;
    let d=p.cols;
    let h=wg.y*32;
    let hd=d/2;
    let dst=p.dst+row*hd+h;
    if t>=n{
        if lane<8 {
            mem[dst/4+lane]=V(0.);
            mem[(dst+hd)/4+lane]=V(0.);
        }
        return;
    }
    let q=(p.x+row*d+h)/4;
    var q0:array<vec4f,8>;
    var q1:array<vec4f,8>;
    for(var i=0u;i<8;i++){
        q0[i]=vec4f(mem[q+i]);
        q1[i]=vec4f(mem[q+d/4+i]);
    }
    var mx=vec2f(-1e30);
    for(var j=lane;j<n;j+=128){
        let ki=(p.z+(b*hd+h)*p.time)/4+j;
        var s0=vec4f(0.);
        var s1=vec4f(0.);
        for(var i=0u;i<8;i++){
            let key=vec4f(mem[ki+i*p.time]);
            s0=fma(q0[i],key,s0);
            s1=fma(q1[i],key,s1);
        }
        let scores=vec2f(dot(s0,vec4f(0.1767766952966369)),dot(s1,vec4f(0.1767766952966369)));
        dots[j]=scores;
        mx=max(mx,scores);
    }
    sums[lane]=mx;
    workgroupBarrier();
    for(var step=64u;step>0;step>>=1u){
        if lane<step {sums[lane]=max(sums[lane],sums[lane+step]);}
        workgroupBarrier();
    }
    mx=sums[0];
    workgroupBarrier();
    var sum=vec2f(0.);
    for(var j=lane;j<n;j+=128){
        let a=exp(dots[j]-mx);
        dots[j]=a;
        sum+=a;
    }
    sums[lane]=sum;
    workgroupBarrier();
    for(var step=64u;step>0;step>>=1u){
        if lane<step {sums[lane]+=sums[lane+step];}
        workgroupBarrier();
    }
    let norm=1.0/sums[0];
    let channel=(lane%8)*4;
    var acc0=vec4f(0.);
    var acc1=vec4f(0.);
    for(var j=lane/8;j<n;j+=16){
        let v=read4(p.res+(b*hd+h)*p.time+j*32+channel);
        acc0=fma(v,vec4f(dots[j].x),acc0);
        acc1=fma(v,vec4f(dots[j].y),acc1);
    }
    partial[lane]=acc0;
    partial[lane+128]=acc1;
    workgroupBarrier();
    if lane<16{
        let offset=lane/8;
        var v=vec4f(0.);
        for(var i=0u;i<16;i++){v+=partial[offset*128+i*8+lane%8];}
        let outGate=read4(p.y+(row+offset)*hd*3+d+h+channel);
        put(dst+offset*hd+channel,select(vec4f(0.),v*norm[offset]*sigmoid(outGate),t+offset<n));
    }
}

@compute @workgroup_size(128)
fn mean(@builtin(global_invocation_id) id:vec3u){
    let c=id.x*4;
    if c>=p.cols{return;}
    let b=id.y;
    let n=lengthAt(b,4u);
    var sum=vec4f(0.);
    for(var t=0u;t<n;t++){
        sum+=read4(p.x+(b*p.time+t)*p.cols*2+c);
    }
    put(p.dst+b*p.cols+c,sum/f32(n)*coeff(p.extra+c));
}

@compute @workgroup_size(128)
fn convolution(@builtin(global_invocation_id) id:vec3u){
    let i=id.x*4;
    if i>=p.rows*p.cols{return;}
    let c=i%p.cols;
    let row=i/p.cols;
    let b=row/p.time;
    let n=lengthAt(b,4u);
    let x=p.x+row*p.cols*2+c;
    var v=coeff(p.bias+c);
    for(var k=0u;k<5;k++){
        let at=row%p.time+k;
        if at>=2 && at<n+2{
            let a=p.x+(row+k-2)*p.cols*2+c;
            v=fma(read4(a),coeff(p.extra+k*p.cols+c),v);
        }
    }
    let gated=(v+read4(p.y+b*p.cols+c))*sigmoid(read4(x+p.cols));
    put(p.dst+i,silu(gated));
}

// One workgroup produces a 10 ms hop. The five 64-point transforms fit
// in workgroup storage, including their nonnegative-frequency power bins.
@group(0) @binding(6) var<storage,read> pcm:array<f32>;
var<workgroup> spectrum:array<vec2f,320>;
var<workgroup> energy:array<f32,161>;
var<workgroup> channels:array<f32,64>;

fn turn(i:u32,x:vec2f)->vec2f{
    let cs=coeff(p.extra+4*i).xy;
    return vec2f(x.x*cs.x-x.y*cs.y,x.x*cs.y+x.y*cs.x);
}

@compute @workgroup_size(64)
fn mel(@builtin(workgroup_id) work:vec3u,@builtin(local_invocation_index) tid:u32){
    let frame=work.x;
    let lane=work.y;
    let out=p.dst+(lane*p.time+frame)*64;
    if frame>=lens[lane] {
        if tid<16 {mem[out/4+tid]=V(0.);}
        return;
    }
    let pos=lane*p.k+frame*160;
    let j=reverseBits(tid)>>26u;
    for(var unit=0u;unit<5;unit++){
        let i=unit+j*5;
        spectrum[unit*64+tid]=vec2f(pcm[pos+i]*param(p.bias+i),0.);
    }
    workgroupBarrier();
    for(var halfStep=1u;halfStep<=32;halfStep*=2){
        let k=tid%halfStep;
        let off=(tid%32/halfStep)*2*halfStep+k;
        let twiddle=(160/halfStep)*k;
        for(var unit=tid/32;unit<5;unit+=2){
            let a=unit*64+off;
            let b=a+halfStep;
            let u=spectrum[a];
            let v=turn(twiddle,spectrum[b]);
            spectrum[a]=u+v;
            spectrum[b]=u-v;
        }
        workgroupBarrier();
    }
    for(var n=tid;n<161;n+=64){
        var y=spectrum[tid];
        for(var r=1u;r<5;r++){
            y+=turn((r*n)%320,spectrum[r*64+tid]);
        }
        energy[n]=dot(y,y);
    }
    workgroupBarrier();
    let low=u32(param(p.y+2*tid));
    let high=u32(param(p.y+2*tid+1));
    var sum=0.;
    for(var k=low;k<high;k++){sum+=param(p.z+tid*161+k)*energy[k];}
    channels[tid]=log(clamp(sum,1e-9,1e9));
    workgroupBarrier();
    if tid<16{
        let i=tid*4;
        put(out+i,vec4f(channels[i],channels[i+1],channels[i+2],channels[i+3]));
    }
}
