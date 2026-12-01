use std::io::{self, BufRead, Cursor, Read, Seek};
use std::path::Path;

use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};

use crate::error::AppResult;

pub fn image_dimensions_oriented(path: &Path) -> Option<(u32, u32)> {
    with_header_decoder(path, |decoder| {
        let (width, height) = decoder.dimensions();
        match decoder.orientation() {
            Ok(
                Orientation::Rotate90
                | Orientation::Rotate270
                | Orientation::Rotate90FlipH
                | Orientation::Rotate270FlipH,
            ) => (height, width),
            _ => (width, height),
        }
    })
    .ok()
}

pub fn has_non_identity_orientation(path: &Path) -> bool {
    with_header_decoder(path, |decoder| {
        decoder
            .orientation()
            .is_ok_and(|orientation| orientation != Orientation::NoTransforms)
    })
    .unwrap_or(false)
}

pub fn decode_oriented(path: &Path) -> AppResult<DynamicImage> {
    decode_reader_oriented(ImageReader::open(path)?, Limits::default())
}

pub(crate) fn decode_reader_oriented(
    reader: ImageReader<impl BufRead + Seek>,
    mut limits: Limits,
) -> AppResult<DynamicImage> {
    let mut reader = reader.with_guessed_format()?;
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder()?;
    // Preserve ImageReader::decode's budget for the decoded pixel buffer.
    limits.reserve(decoder.total_bytes())?;
    decoder.set_limits(limits)?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    Ok(image)
}

fn with_header_decoder<T>(
    path: &Path,
    read: impl FnOnce(&mut dyn ImageDecoder) -> T,
) -> AppResult<T> {
    let reader = ImageReader::open(path)?.with_guessed_format()?;
    if reader.format() == Some(ImageFormat::Jpeg) {
        // image 0.25.10 buffers the entire JPEG input when building a decoder.
        // Feed it only the markers through the first Start of Scan for metadata.
        let header = jpeg_header(reader.into_inner())?;
        let mut decoder =
            ImageReader::with_format(Cursor::new(header), ImageFormat::Jpeg).into_decoder()?;
        Ok(read(&mut decoder))
    } else {
        Ok(read(&mut reader.into_decoder()?))
    }
}

fn jpeg_header(mut input: impl Read) -> io::Result<Vec<u8>> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid JPEG header");
    let mut pair = [0; 2];
    input.read_exact(&mut pair)?;
    if pair != [0xff, 0xd8] {
        return Err(invalid());
    }
    let mut header = pair.to_vec();
    loop {
        input.read_exact(&mut pair)?;
        if pair[0] != 0xff {
            return Err(invalid());
        }
        while pair[1] == 0xff {
            input.read_exact(&mut pair[1..])?;
        }
        let marker = pair[1];
        header.extend_from_slice(&pair);
        match marker {
            0x00 | 0xd8 | 0xd9 => return Err(invalid()),
            0x01 | 0xd0..=0xd7 => continue,
            _ => {}
        }
        input.read_exact(&mut pair)?;
        let length = usize::from(u16::from_be_bytes(pair))
            .checked_sub(2)
            .ok_or_else(invalid)?;
        header.extend_from_slice(&pair);
        let start = header.len();
        header.resize(start + length, 0);
        input.read_exact(&mut header[start..])?;
        if marker == 0xda {
            return Ok(header);
        }
    }
}

#[cfg(test)]
#[path = "orientation_tests.rs"]
pub(crate) mod tests;
