// One-time device layout conversion. The 4-bit path keeps integer codes and
// shares a scale across K. Other matrices are transposed to [K, N].
struct Plan {
    start: u32, params: u32, beforeN: u32, beforeK: u32,
    bits: u32, grouping: u32, affine: u32, transpose: u32,
}
@group(0) @binding(0) var<storage,read> src:array<u32>;
@group(0) @binding(1) var<storage,read_write> dst:array<u32>;
@group(0) @binding(2) var<uniform> p:Plan;

fn halfword(base:u32,i:u32)->f32 {
    return unpack2x16float(src[base+i/2])[i%2];
}

fn scaleOffset(g:u32)->vec2f {
    if p.affine!=0 {return unpack2x16float(src[p.params+g]);}
    let s=halfword(p.params,g);
    return vec2f(s,-f32(1u<<(p.bits-1u))*s);
}

fn coefficient(i:u32)->f32 {
    if p.bits==16 {return halfword(p.start,i);}
    if p.bits==32 {return bitcast<f32>(src[p.start+i]);}
    let at=i*p.bits;
    let n=f32((src[p.start+at/32]>>(at%32))&((1u<<p.bits)-1u));
    let st=scaleOffset(i/p.grouping);
    return n*st.x+st.y;
}

@compute @workgroup_size(16,8)
fn dense(@builtin(global_invocation_id) id:vec3u){
    let rev=p.transpose==1;
    let n=select(p.beforeN,p.beforeK,rev);
    let k=select(p.beforeK,p.beforeN,rev);
    let i=id.x*2;
    if i>=n || id.y>=k {return;}
    let row=select(i*k+id.y,id.y*n+i,rev);
    let value=vec2f(coefficient(row),coefficient(row+select(k,1u,rev)));
    let d=id.y*n+i;
    if HALF {
        dst[d/2]=pack2x16float(value);
    }else{
        dst[d]=bitcast<u32>(value.x);
        dst[d+1]=bitcast<u32>(value.y);
    }
}

@compute @workgroup_size(16,8)
fn packed(@builtin(global_invocation_id) id:vec3u){
    let n=p.beforeN;
    let k=p.beforeK/8;
    let i=id.x;
    if i>=n || id.y>=k {return;}
    dst[id.y*n+i]=src[p.start+i*k+id.y];
    let groups=p.beforeK/p.grouping;
    if id.y<groups {
        let st=scaleOffset(i*groups+id.y);
        dst[(k+id.y)*n+i]=pack2x16float(st);
    }
}
