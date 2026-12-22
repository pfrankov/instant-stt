//! Apply movie edits to decoded mono samples before finding recognition cuts.
//! Keep a decoder packet and a rolling look-ahead, even for long silent edits.
use super::{RATE, Recording};
use std::collections::VecDeque;

struct Edit {
    start: Option<usize>,
    len: usize,
}

pub(crate) struct Timeline {
    edits: VecDeque<Edit>,
    position: usize,
    length: usize,
    pending: Vec<f32>,
}

impl Timeline {
    pub fn new(pairs: &[i32]) -> Result<Self, &'static str> {
        let mut edits = VecDeque::new();
        let mut length = 0usize;
        let mut previous = 0usize;
        if !pairs.len().is_multiple_of(2) || pairs.len() > 8194 {
            return Err("Invalid movie format");
        }
        for &[at, count] in pairs.as_chunks::<2>().0 {
            if at < -1 || count <= 0 {
                return Err("Invalid movie format");
            }
            let len = count as usize;
            length += len;
            if length > i32::MAX as usize - 22 {
                return Err("Movie is too long");
            }
            let start = if at == -1 {
                None
            } else {
                // Rounding between movie and track clocks can overlap adjacent
                // intervals by one sample. Reverse playback requires a seek.
                if at as usize + 1 < previous {
                    return Err("Unsupported movie edit order");
                }
                let start = previous.max(at as usize);
                previous = start + len;
                Some(start)
            };
            edits.push_back(Edit { start, len });
        }
        if previous == 0 {
            return Err("No audio track");
        }
        Ok(Self {
            edits,
            length,
            position: 0,
            pending: vec![],
        })
    }

    pub fn duration(&self) -> f64 {
        self.length as f64 / RATE as f64
    }

    pub fn next_chunk(&mut self, source: &mut Recording) -> Result<Option<Vec<f32>>, String> {
        let ahead = source.boundary.limit + 2 * RATE;
        while self.pending.len() < ahead {
            let Some(edit) = self.edits.front_mut() else {
                break;
            };
            let mut n = edit.len.min(ahead - self.pending.len());
            if let Some(start) = &mut edit.start {
                while source.pending.is_empty() && !source.eof {
                    source.packet()?;
                }
                if source.pending.is_empty() {
                    // The container can round a final packet up to a movie tick.
                    if edit.len > RATE / 10 {
                        return Err("Incomplete movie audio track".into());
                    }
                    self.pending.resize(self.pending.len() + n, 0.);
                } else if self.position < *start {
                    let skip = (*start - self.position).min(source.pending.len());
                    source.pending.drain(..skip);
                    self.position += skip;
                    continue;
                } else {
                    n = n.min(source.pending.len());
                    self.pending.extend(source.pending.drain(..n));
                    self.position += n;
                    *start += n;
                }
            } else {
                self.pending.resize(self.pending.len() + n, 0.);
            }
            edit.len -= n;
            if edit.len == 0 {
                self.edits.pop_front();
            }
        }
        if self.pending.is_empty() {
            return Ok(None);
        }
        let n = source.boundary.cut_near_turns(
            &self.pending,
            self.pending.len(),
            source.read,
            &source.turns,
        )?;
        source.read += n as u64;
        Ok(Some(self.pending.drain(..n).collect()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn movie_edits_preserve_samples_and_do_not_read_past_the_selected_range() {
        let bytes = include_bytes!("../../tests/fixtures/ru.wav");
        let open = || Recording::open(Box::new(Cursor::new(bytes.to_vec()))).unwrap();
        let original = open().next_chunk().unwrap().unwrap();
        let mut audio = open();
        let mut plan = Timeline::new(&[-1, 400000, 300, 20000, -1, 900, 35000, 4000]).unwrap();
        assert_eq!(plan.duration(), 424900. / RATE as f64);
        let mut out = vec![];
        let first = plan.next_chunk(&mut audio).unwrap().unwrap();
        assert!(audio.rate.is_none());
        out.extend(first);
        while let Some(part) = plan.next_chunk(&mut audio).unwrap() {
            assert!(part.len() <= crate::audio::WINDOW);
            out.extend(part);
        }
        assert_eq!(out.len(), 424900);
        assert!(
            out[..400000]
                .iter()
                .chain(&out[420000..420900])
                .all(|x| *x == 0.)
        );
        assert_eq!(&out[400000..420000], &original[300..20300]);
        assert_eq!(&out[420900..], &original[35000..39000]);
        assert!(!audio.eof);
    }

    #[test]
    fn review_uses_the_movie_clock_across_leading_empty_edits() {
        let bytes = include_bytes!("../../tests/fixtures/ru.wav");
        let mut audio = Recording::open(Box::new(Cursor::new(bytes.to_vec())))
            .unwrap()
            .file_windows();
        audio.refine(&[1150, 1151, 2200, 2201]).unwrap();
        let mut movie = Timeline::new(&[-1, (52 * RATE) as i32, 0, RATE as i32]).unwrap();
        // Two pauses at 23 and 44 seconds precede the audio track.
        for seconds in [23, 21, 9] {
            assert_eq!(
                movie.next_chunk(&mut audio).unwrap().unwrap().len(),
                seconds * RATE
            );
        }
        assert!(movie.next_chunk(&mut audio).unwrap().is_none());
        assert_eq!(audio.read, (53 * RATE) as u64);
    }

    #[test]
    fn reject_invalid_or_unbounded_edits() {
        for edits in [
            &[1][..],
            &[-1, 1000],
            &[0, i32::MAX],
            &[-2, 1],
            &[0, 0],
            &[10, 100, 0, 1],
        ] {
            assert!(Timeline::new(edits).is_err());
        }
    }
}
