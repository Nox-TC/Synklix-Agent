// Fixed binary protocol over stdio. The worker never opens repository paths.
use std::{
    env,
    io::{self, Read, Write},
    thread,
};
fn number(input: &mut &[u8]) -> u32 {
    u32::from_le_bytes(input.split_off(..4).unwrap().try_into().unwrap())
}
fn filter(text: &[u8], size: u32) -> Vec<u8> {
    assert!(size.is_power_of_two() && (128..=8192).contains(&size));
    let mut bits = vec![0u32; size as usize / 4];
    let mask = bits.len() - 1;
    for (n, line) in text.split(|&v| v == 10).enumerate() {
        let field = 1u32 << (n % 32);
        for triple in line.windows(3) {
            let hash = (triple[0] as u32).wrapping_mul(0x9e3779b1)
                ^ (triple[1] as u32).wrapping_mul(0x85ebca77)
                ^ (triple[2] as u32).wrapping_mul(0xc2b2ae3d);
            bits[((hash ^ (hash >> 16)) as usize) & mask] |= field;
        }
    }
    bits.into_iter().flat_map(u32::to_le_bytes).collect()
}
fn find(text: &[u8], mask: u32, query: &str, limit: usize) -> Vec<u8> {
    let source = std::str::from_utf8(text).unwrap();
    source
        .split('\n')
        .enumerate()
        .filter(|(i, line)| mask & (1u32 << (i % 32)) != 0 && line.contains(query))
        .take(limit)
        .flat_map(|(i, _)| (i as u32).to_le_bytes())
        .collect()
}
fn main() -> io::Result<()> {
    let workers = env::args().nth(1).unwrap().parse::<usize>().unwrap();
    assert!((1..=16).contains(&workers));
    let mut data = Vec::new();
    io::stdin().take(64 * 1024 * 1024).read_to_end(&mut data)?;
    let mut input = data.as_slice();
    let size = number(&mut input) as usize;
    let limit = number(&mut input) as usize;
    assert!(limit <= 256 && size <= 2048);
    let query = std::str::from_utf8(input.split_off(..size).unwrap()).unwrap();
    let mut jobs = Vec::new();
    while !input.is_empty() {
        let len = number(&mut input) as usize;
        let mask = number(&mut input);
        let text = input.split_off(..len).unwrap();
        jobs.push((text, mask));
        assert!(jobs.len() <= 8192);
    }
    let count = workers.min(jobs.len());
    if count == 0 {
        return Ok(());
    }
    let results = thread::scope(|scope| {
        let handles = (0..count)
            .map(|id| {
                let jobs = &jobs;
                scope.spawn(move || {
                    jobs.iter()
                        .skip(id)
                        .step_by(count)
                        .map(|&(text, mask)| {
                            if query.is_empty() {
                                filter(text, mask)
                            } else {
                                find(text, mask, query, limit)
                            }
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect::<Vec<_>>();
        handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .collect::<Vec<_>>()
    });
    let mut out = io::BufWriter::new(io::stdout().lock());
    for i in 0..jobs.len() {
        let row = &results[i % count][i / count];
        out.write_all(&(row.len() as u32).to_le_bytes())?;
        out.write_all(row)?;
    }
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filter_preserves_line_bits_across_wrap() {
        let data = format!("abc{}abc\nabc", "\n".repeat(31));
        let mask = filter(data.as_bytes(), 128);
        let hit = mask
            .as_chunks::<4>()
            .0
            .iter()
            .copied()
            .map(u32::from_le_bytes)
            .filter(|&v| v != 0)
            .collect::<Vec<_>>();
        assert_eq!(hit, vec![1 | (1 << 31)]);
    }

    #[test]
    fn exact_search_confirms_matches_and_honors_limit() {
        assert_eq!(
            find("one\n🌍\n🌍".as_bytes(), 2, "🌍", 2),
            1u32.to_le_bytes()
        );
        assert_eq!(
            find(b"text\nmore text", u32::MAX, "text", 1),
            0u32.to_le_bytes()
        );
        assert!(find(b"unrelated", u32::MAX, "xyz", 1).is_empty());
    }
}
