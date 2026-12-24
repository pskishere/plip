use objc2_core_foundation::{
    CFBoolean, CFData, CFDictionary, CFMutableData, CFNumber, CFRetained, CFString, CFType,
};
use std::ptr::NonNull;

type ImageOptions = CFDictionary<CFString, CFType>;

const READER_MAX_PIXELS: f64 = 6_000_000.0;
const READER_MAX_WIDTH: f64 = 1600.0;
const READER_MAX_SIDE: f64 = 12_288.0;
const COVER_MAX_SIDE: i32 = 1600;

#[link(name = "ImageIO", kind = "framework")]
extern "C" {
    static kCGImageSourceShouldCache: &'static CFString;
    static kCGImageSourceShouldCacheImmediately: &'static CFString;
    static kCGImageSourceCreateThumbnailFromImageAlways: &'static CFString;
    static kCGImageSourceCreateThumbnailWithTransform: &'static CFString;
    static kCGImageSourceThumbnailMaxPixelSize: &'static CFString;
    static kCGImageDestinationLossyCompressionQuality: &'static CFString;

    fn CGImageSourceCreateWithData(data: &CFData, options: &ImageOptions) -> *mut CFType;
    fn CGImageSourceCreateThumbnailAtIndex(
        source: &CFType,
        index: usize,
        options: &ImageOptions,
    ) -> *mut CFType;
    fn CGImageDestinationCreateWithData(
        data: &CFMutableData,
        image_type: &CFString,
        image_count: usize,
        options: Option<&ImageOptions>,
    ) -> *mut CFType;
    fn CGImageDestinationAddImage(
        destination: &CFType,
        image: &CFType,
        options: Option<&ImageOptions>,
    );
    fn CGImageDestinationFinalize(destination: &CFType) -> bool;
}

pub fn page_for_display(
    query: Option<&str>,
    mime: &'static str,
    bytes: Vec<u8>,
) -> Option<(&'static str, Vec<u8>)> {
    let query = query.unwrap_or_default();
    if query.split('&').any(|part| part == "display=original") {
        return Some((mime, bytes));
    }
    let cover = query.split('&').any(|part| part == "display=cover");
    let Ok(size) = imagesize::blob_size(&bytes) else {
        return Some((mime, bytes));
    };
    let max_side = if cover {
        COVER_MAX_SIDE
    } else {
        reader_max_side(size.width, size.height)?
    };
    if size.width.max(size.height) <= max_side as usize {
        return Some((mime, bytes));
    }
    let (output_mime, image_type) = if mime == "image/jpeg" {
        ("image/jpeg", "public.jpeg")
    } else {
        ("image/png", "public.png")
    };
    resize(&bytes, max_side, image_type).map(|data| (output_mime, data))
}

fn reader_max_side(width: usize, height: usize) -> Option<i32> {
    if width == 0 || height == 0 {
        return None;
    }
    let width = width as f64;
    let height = height as f64;
    let long_side = width.max(height);
    // Preserve the width of vertical comics wherever the decoded pixel budget permits.
    let scale = (READER_MAX_PIXELS / (width * height))
        .sqrt()
        .min(READER_MAX_WIDTH / width)
        .min(READER_MAX_SIDE / long_side)
        .min(1.0);
    Some((long_side * scale).floor().max(1.0) as i32)
}

fn resize(bytes: &[u8], max_side: i32, image_type: &str) -> Option<Vec<u8>> {
    objc2::rc::autoreleasepool(|_| {
        let data = CFData::from_bytes(bytes);
        let max_side = CFNumber::new_i32(max_side);
        let quality = CFNumber::new_f64(0.89);
        let image_type = CFString::from_str(image_type);
        let output = CFMutableData::new(None, 0)?;
        // The keys belong to ImageIO, and each Create function returns an owned CF object.
        unsafe {
            let source_options = CFDictionary::from_slices(
                &[kCGImageSourceShouldCache],
                &[CFBoolean::new(false).as_ref()],
            );
            let source = CFRetained::from_raw(NonNull::new(CGImageSourceCreateWithData(
                &data,
                &source_options,
            ))?);
            let preview_options = CFDictionary::from_slices(
                &[
                    kCGImageSourceCreateThumbnailFromImageAlways,
                    kCGImageSourceCreateThumbnailWithTransform,
                    kCGImageSourceShouldCacheImmediately,
                    kCGImageSourceThumbnailMaxPixelSize,
                ],
                &[
                    CFBoolean::new(true).as_ref(),
                    CFBoolean::new(true).as_ref(),
                    CFBoolean::new(true).as_ref(),
                    max_side.as_ref(),
                ],
            );
            let image = CFRetained::from_raw(NonNull::new(CGImageSourceCreateThumbnailAtIndex(
                &source,
                0,
                &preview_options,
            ))?);
            let destination = CFRetained::from_raw(NonNull::new(
                CGImageDestinationCreateWithData(&output, &image_type, 1, None),
            )?);
            let encoding_options = CFDictionary::from_slices(
                &[kCGImageDestinationLossyCompressionQuality],
                &[quality.as_ref()],
            );
            CGImageDestinationAddImage(&destination, &image, Some(&encoding_options));
            if !CGImageDestinationFinalize(&destination) {
                return None;
            }
        }
        Some(output.to_vec())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_tall_webtoon_readable_within_the_pixel_budget() {
        let side = reader_max_side(960, 16_800).unwrap();
        let scaled_width = 960 * side / 16_800;
        assert!(scaled_width > 500);
        assert!(f64::from(scaled_width * side) <= READER_MAX_PIXELS);
        assert_eq!(reader_max_side(720, 1008), Some(1008));
        assert_eq!(reader_max_side(3200, 1600), Some(1600));
        assert_eq!(reader_max_side(96, 48_000), Some(12_288));
    }
}
