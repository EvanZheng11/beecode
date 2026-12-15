use std::{collections::VecDeque, io::Cursor};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use codeg_protocol::computer::types::{AgentTarget, ComputerActRequest, PointTarget};
use image::{DynamicImage, ImageFormat, RgbaImage};
use serde::Deserialize;
use serde_json::{json, Value};

const PREFIX: &str = "crop:";
const MAX_TRANSFORMS: usize = 8;

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Crop {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

impl Crop {
    pub(super) fn parse(arguments: &Value) -> Result<Option<Self>, String> {
        let Some(value) = arguments.get("crop") else {
            return Ok(None);
        };
        let crop: Self = serde_json::from_value(value.clone())
            .map_err(|_| "computer_screenshot: crop needs integer x, y, width and height")?;
        if crop.width == 0 || crop.height == 0
            || crop.x.checked_add(crop.width).is_none()
            || crop.y.checked_add(crop.height).is_none()
        {
            return Err("computer_screenshot: invalid crop bounds".into());
        }
        Ok(Some(crop))
    }

    pub(super) fn apply(self, max: Option<u32>, target: String, outcome: &mut Value)
        -> Result<Option<Transform>, String>
    {
        let Some(capture) = outcome.get_mut("capture").filter(|value| value.is_object()) else {
            return Ok(None);
        };
        if capture["targetId"].as_str() != Some(target.as_str())
            || capture["mime"].as_str() != Some("image/png")
        {
            return Err("Unexpected source screenshot.".into());
        }
        let source_generation = capture["generation"].as_str().filter(|s| !s.is_empty())
            .ok_or("Source screenshot has no generation.")?.to_owned();
        let bytes = STANDARD.decode(capture["data"].as_str().unwrap_or_default())
            .map_err(|_| "Invalid source screenshot encoding.")?;
        let image = image::load_from_memory_with_format(&bytes, ImageFormat::Png)
            .map_err(|_| "Invalid source screenshot PNG.")?;
        let (source_width, source_height) = (image.width(), image.height());
        if capture["width"].as_u64() != Some(u64::from(source_width))
            || capture["height"].as_u64() != Some(u64::from(source_height))
            || self.x + self.width > source_width || self.y + self.height > source_height
        {
            return Err(format!("Crop exceeds the {source_width}×{source_height} px source."));
        }

        let long_edge = self.width.max(self.height);
        let factor = f64::from(max.unwrap_or(long_edge).min(long_edge)) / f64::from(long_edge);
        let width = (f64::from(self.width) * factor).round().max(1.0) as u32;
        let height = (f64::from(self.height) * factor).round().max(1.0) as u32;
        // 同一个采样函数生成图像并换算点击，避免混入 d1 遮盖边缘外的像素。
        let cropped = RgbaImage::from_fn(width, height, |x, y| {
            image::GenericImageView::get_pixel(
                &image,
                self.x + sample(x, self.width, width),
                self.y + sample(y, self.height, height),
            )
        });
        let mut png = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(cropped).write_to(&mut png, ImageFormat::Png)
            .map_err(|_| "Could not encode cropped screenshot.")?;

        let generation = format!("{PREFIX}{}", uuid::Uuid::new_v4());
        capture["generation"] = json!(generation);
        capture["width"] = json!(width);
        capture["height"] = json!(height);
        capture["data"] = json!(STANDARD.encode(png.into_inner()));
        capture["coordinateTransform"] = json!({
            "sourceWidth": source_width,
            "sourceHeight": source_height,
            "offsetX": self.x,
            "offsetY": self.y,
            "scaleX": f64::from(self.width) / f64::from(width),
            "scaleY": f64::from(self.height) / f64::from(height),
        });
        Ok(Some(Transform { target, generation, source_generation, crop: self, width, height }))
    }
}

// 返回目标像素中心对应的源像素。落在边界时取右侧或下侧像素。
fn sample(position: u32, source: u32, output: u32) -> u32 {
    (((u128::from(position) * 2 + 1) * u128::from(source)) / (2 * u128::from(output))) as u32
}

pub(super) struct Transform {
    target: String,
    generation: String,
    source_generation: String,
    crop: Crop,
    width: u32,
    height: u32,
}

#[derive(Default)]
pub(super) struct CropTransforms(VecDeque<Transform>);

impl CropTransforms {
    pub(super) fn insert(&mut self, transform: Transform) {
        if self.0.len() == MAX_TRANSFORMS {
            self.0.pop_front();
        }
        self.0.push_back(transform);
    }

    pub(super) fn map(
        &self,
        target: &str,
        action: &mut ComputerActRequest,
    ) -> Result<(), String> {
        let point = |point: &mut PointTarget| {
            if !point.generation.starts_with(PREFIX) {
                return Ok(());
            }
            let map = self.0.iter().find(|map| map.generation == point.generation && map.target == target)
                .ok_or("Unknown cropped screenshot for this target. Take a new screenshot.")?;
            if !(0.0..f64::from(map.width)).contains(&point.x)
                || !(0.0..f64::from(map.height)).contains(&point.y)
            {
                return Err("Coordinates are outside the cropped screenshot.");
            }
            point.x = f64::from(map.crop.x + sample(point.x as u32, map.crop.width, map.width));
            point.y = f64::from(map.crop.y + sample(point.y as u32, map.crop.height, map.height));
            point.generation.clone_from(&map.source_generation);
            Ok(())
        };
        let element = |generation: &str| {
            if generation.starts_with(PREFIX) {
                Err("Cropped screenshot generations can only be used with coordinates.")
            } else {
                Ok(())
            }
        };
        use ComputerActRequest::*;
        match action {
            Click { target, .. } | Scroll { target: Some(target), .. } => match target {
                AgentTarget::Point(target) => point(target)?,
                AgentTarget::Element(target) => element(&target.generation)?,
            },
            Drag { from, to, .. } => {
                point(from)?;
                point(to)?;
            }
            Type { target, .. } | SetValue { target, .. }
            | Key { target: Some(target), .. } | HoldKey { target: Some(target), .. } => {
                element(&target.generation)?;
            }
            _ => {}
        }
        Ok(())
    }
}
