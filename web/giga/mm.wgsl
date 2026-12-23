// A 64 x 64 output tile. 128 lanes load 32 values along K per pair of
// barriers and accumulate 8 x 4 per lane. The 144-wide dense convolution
// needs a masked final slice. All packed depths are multiples of 64.
var<workgroup> leftTile:array<V,512>;
var<workgroup> rightTile:array<V,512>;

fn factors(packed:vec4u)->mat2x4f{
    let x=unpack2x16float(packed.x);
    let y=unpack2x16float(packed.y);
    let z=unpack2x16float(packed.z);
    let w=unpack2x16float(packed.w);
    return mat2x4f(vec4f(x.x,y.x,z.x,w.x),vec4f(x.y,y.y,z.y,w.y));
}

fn stageCodes(base:u32,col:u32,lid:vec3u){
    if lid.y<4 {
        let j=base+lid.y*8;
        let index=col/4;
        let width=p.cols/4;
        let codes=integers[(j/8)*width+index];
        let params4=integers[(p.k/8+j/p.group)*width+index];
        let f=factors(params4);
        for(var i=0u;i<8;i++){
            let q=vec4f((codes>>vec4u(4*i))&vec4u(15));
            rightTile[(lid.y*8+i)*16+lid.x]=V(q*f[0]+f[1]);
        }
    }
}

fn stageDense(base:u32,col:u32,lid:vec3u,linear:u32) {
    for(var i=0u;i<4;i++){
        let j=base+lid.y+i*8;
        var v=V(0.);
        if col<p.cols && j<p.k {v=matrix[(j*p.cols+col)/4];}
        rightTile[linear+i*128]=v;
    }
}

fn done(row:u32,col:u32,acc:vec4f){
    if row>=p.rows || col>=p.cols{return;}
    let at=row*p.cols+col;
    var v=acc+coeff(p.bias+col);
    if p.mode==1 {
        v=silu(v);
    }else if p.mode==2{
        v+=read4(p.res+at);
    }else if p.mode==3{
        let time=row/p.extra;
        v=select(vec4f(0.),silu(v),time%p.time<lengthAt(time/p.time,p.ds));
    }
    put(p.dst+at,v);
}

fn multiply(lid:vec3u,wg:vec3u,lane:u32,packed:bool) {
    let first=wg.y*64;
    let col=wg.x*64+lid.x*4;
    var acc:array<vec4f,8>;
    for(var base=0u;base<p.k;base+=32) {
        let j=lane%8;
        let row=lane/8;
        let off=p.x+min(base+j*4,p.k-4);
        var multiplier=V(1.);
        if p.tag!=0 {multiplier=V(coeff(p.tag+base+j*4));}
        for(var z=0u;z<4;z++){
            let r=row+z*16;
            leftTile[j*64+r]=mem[(off+min(first+r,p.rows-1)*p.k)/4]*multiplier;
        }
        if packed {stageCodes(base,col,lid);}
        else {stageDense(base,col,lid,lane);}
        workgroupBarrier();
        for(var k=0u;k<8;k++){
            let v0=vec4f(rightTile[64*k+lid.x]);
            let v1=vec4f(rightTile[64*k+lid.x+16]);
            let v2=vec4f(rightTile[64*k+lid.x+32]);
            let v3=vec4f(rightTile[64*k+lid.x+48]);
            for(var r=0u;r<8;r++){
                let a=vec4f(leftTile[k*64+lid.y+8*r]);
                var c=fma(a.xxxx,v0,acc[r]);
                c=fma(a.yyyy,v1,c);
                c=fma(a.zzzz,v2,c);
                acc[r]=fma(a.wwww,v3,c);
            }
        }
        workgroupBarrier();
    }
    for(var r=0u;r<8;r++){done(first+lid.y+8*r,col,acc[r]);}
}

@compute @workgroup_size(16,8)
fn linear(@builtin(local_invocation_id) l:vec3u,@builtin(workgroup_id) w:vec3u,@builtin(local_invocation_index) t:u32){
    multiply(l,w,t,false);
}
@compute @workgroup_size(16,8)
fn linear4(@builtin(local_invocation_id) l:vec3u,@builtin(workgroup_id) w:vec3u,@builtin(local_invocation_index) t:u32){
    multiply(l,w,t,true);
}
