// Lossless rANS for packed bytes. The JS host provides disjoint input,
// scratch and output regions. The unpacked checkpoint is SHA-256 verified.
#![no_std]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}
const R: u32 = 15;
const TOTAL: usize = 1 << R;
const L: u32 = 1 << 23;
#[unsafe(no_mangle)]
pub extern "C" fn decode(src: usize, n: usize, dst: usize, m: usize, bits: u32) -> u32 {
    let capacity = core::arch::wasm32::memory_size(0) * 65536;
    if src < 2097152
        || dst < 2097152
        || bits != 8
        || n < 528
        || m == 0
        || m % 4 != 0
        || src.saturating_add(n) > capacity
        || dst.saturating_add(m) > capacity
        || (src < dst + m && dst < src + n)
    {
        return 1;
    }
    let data = unsafe { core::slice::from_raw_parts(src as *const u8, n) };
    let output = unsafe { core::slice::from_raw_parts_mut(dst as *mut u8, m) };
    let mut symbols = [0u8; TOTAL];
    let mut ranges = [0u32; 256];
    let mut base = 0usize;
    for (i, z) in data[..512].chunks_exact(2).enumerate() {
        let f = u16::from_le_bytes([z[0], z[1]]) as usize;
        if base + f > TOTAL {
            return 2;
        }
        symbols[base..base + f].fill(i as u8);
        ranges[i] = ((f as u32) << 16) | base as u32;
        base += f;
    }
    if base != TOTAL {
        return 3;
    }
    let mut s: [u32; 4] = core::array::from_fn(|i| {
        u32::from_le_bytes(data[512 + i * 4..516 + i * 4].try_into().unwrap())
    });
    if s.iter().any(|x| *x < L || *x >= L << 8) {
        return 4;
    }
    let mut p = 528;
    for group in output.as_chunks_mut::<4>().0 {
        let mut ids = 0u32;
        let mut counts = [0usize; 4];
        for k in 0..4 {
            let lo = s[k] & (TOTAL as u32 - 1);
            let id = symbols[lo as usize];
            let interval = ranges[id as usize];
            ids |= (id as u32) << (k * 8);
            let v = (s[k] >> R) * (interval >> 16) + lo - (interval & 65535);
            counts[k] = usize::from(v < L) + usize::from(v < (L >> 8));
            s[k] = v;
        }
        *group = ids.to_le_bytes();
        if p + 8 <= n {
            let bytes = u64::from_be_bytes(data[p..p + 8].try_into().unwrap());
            let mut reg = bytes;
            for k in 0..4 {
                let shift = counts[k] << 3;
                let fill = ((reg >> 48) as u32) >> (16 - shift);
                s[k] = (s[k] << shift) | fill;
                reg <<= shift;
                p += counts[k];
            }
        } else {
            for k in 0..4 {
                if p + counts[k] > n {
                    return 5;
                }
                for _ in 0..counts[k] {
                    s[k] = (s[k] << 8) | (data[p] as u32);
                    p += 1;
                }
            }
        }
    }
    if p != n || s != [L; 4] {
        return 6;
    }
    0
}
