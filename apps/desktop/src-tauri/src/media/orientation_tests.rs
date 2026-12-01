use std::{fs, path::Path};

use image::codecs::{jpeg::JpegEncoder, png::PngEncoder, webp::WebPEncoder};
use image::{DynamicImage, ExtendedColorType, ImageEncoder, Rgb, RgbImage};

use super::*;

pub(crate) const RAW_DIMENSIONS: (u32, u32) = (96, 64);
const COLORS: [[u8; 3]; 4] = [[240, 20, 20], [20, 240, 20], [20, 20, 240], [240, 240, 20]];

pub(crate) fn write_oriented_fixture(path: &Path, orientation: u8) {
    let (width, height) = RAW_DIMENSIONS;
    let image = RgbImage::from_fn(width, height, |x, y| {
        Rgb(COLORS[usize::from(x >= width / 2) + 2 * usize::from(y >= height / 2)])
    });
    // A little-endian TIFF IFD with one SHORT Orientation entry.
    let exif = vec![
        b'I',
        b'I',
        42,
        0,
        8,
        0,
        0,
        0,
        1,
        0,
        0x12,
        0x01,
        3,
        0,
        1,
        0,
        0,
        0,
        orientation,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
    ];
    let file = fs::File::create(path).unwrap();
    fn write(mut encoder: impl ImageEncoder, exif: Vec<u8>, image: &RgbImage) {
        encoder.set_exif_metadata(exif).unwrap();
        encoder
            .write_image(
                image,
                image.width(),
                image.height(),
                ExtendedColorType::Rgb8,
            )
            .unwrap();
    }
    match path.extension().and_then(|ext| ext.to_str()).unwrap() {
        "jpg" => write(JpegEncoder::new_with_quality(file, 95), exif, &image),
        "png" => write(PngEncoder::new(file), exif, &image),
        "webp" => write(WebPEncoder::new_lossless(file), exif, &image),
        ext => panic!("unsupported fixture format {ext}"),
    }
}

pub(crate) fn assert_oriented(image: &DynamicImage, orientation: u8) {
    let (width, height) = RAW_DIMENSIONS;
    let expected_dimensions = if orientation >= 5 {
        (height, width)
    } else {
        (width, height)
    };
    assert_eq!((image.width(), image.height()), expected_dimensions);
    let image = image.to_rgb8();
    let (width, height) = image.dimensions();
    let corners = [
        (5, 5),
        (width - 6, 5),
        (5, height - 6),
        (width - 6, height - 6),
    ];
    let expected = match orientation {
        1 => [0, 1, 2, 3],
        2 => [1, 0, 3, 2],
        3 => [3, 2, 1, 0],
        4 => [2, 3, 0, 1],
        5 => [0, 2, 1, 3],
        6 => [2, 0, 3, 1],
        7 => [3, 1, 2, 0],
        8 => [1, 3, 0, 2],
        _ => panic!("invalid test orientation"),
    };
    for ((x, y), expected) in corners.into_iter().zip(expected) {
        let actual = image.get_pixel(x, y).0;
        assert!(
            actual
                .iter()
                .zip(COLORS[expected])
                .all(|(&actual, expected)| actual.abs_diff(expected) < 30),
            "orientation {orientation}, pixel ({x}, {y}): expected {:?}, got {actual:?}",
            COLORS[expected]
        );
    }
}

#[test]
fn probe_and_thumbnail_apply_real_exif_for_each_format() {
    let directory = tempfile::tempdir().unwrap();
    for extension in ["jpg", "png", "webp"] {
        for orientation in 1..=8 {
            let source = directory.path().join(format!("source.{extension}"));
            let thumbnail = directory.path().join("thumbnail.jpg");
            write_oriented_fixture(&source, orientation);
            let (width, height) = RAW_DIMENSIONS;
            let dimensions = if orientation >= 5 {
                (height, width)
            } else {
                (width, height)
            };
            let meta = crate::media::probe::probe(&source).unwrap();
            assert_eq!(
                (meta.width, meta.height),
                dimensions,
                "{extension} EXIF {orientation}"
            );
            assert_eq!(has_non_identity_orientation(&source), orientation != 1);
            crate::media::thumb::generate(&source, &thumbnail, 480).unwrap();
            assert_oriented(&image::open(&thumbnail).unwrap(), orientation);
            assert!(!has_non_identity_orientation(&thumbnail));
        }
    }
}

#[test]
fn jpeg_geometry_and_orientation_do_not_require_scan_data() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("header.jpg");
    write_oriented_fixture(&source, 6);
    let bytes = fs::read(&source).unwrap();
    let mut input = Cursor::new(&bytes);
    let header = jpeg_header(&mut input).unwrap();
    assert_eq!(header.len(), input.position() as usize);
    assert!(header.len() < bytes.len());
    fs::write(&source, header).unwrap();
    assert_eq!(image_dimensions_oriented(&source), Some((64, 96)));
    assert!(has_non_identity_orientation(&source));
}
