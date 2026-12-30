//! Provider 清单与宿主预设 JSON 的解析。
//!
//! 宿主把预设写成 `{"presetId":"pitch-shift","controls":{"semitones":{"value":-2}}}`，
//! 没出现的控件取默认值。清单字段以宿主 `DspProviderControlCard.qml` 与
//! `PlaybackAudioControls::setProviderControl` 实际读取的为准。

#![forbid(unsafe_code)]

use serde_json::Value;

use crate::Error;

pub const PRESET_ID: &str = "pitch-shift";
pub const PRESET_LABEL: &str = "变调";
/// 滑杆范围。引擎本身支持更宽的音程，这里按练歌场景取一个整八度。
pub const MIN_SEMITONES: f64 = -12.0;
pub const MAX_SEMITONES: f64 = 12.0;

pub const MANIFEST_JSON: &str = r#"{
  "schemaVersion": 1,
  "displayName": "简易升降调",
  "description": "只改变音高、不改变播放速度。降调适合练歌与扒谱；速度请继续使用宿主的倍速。",
  "vendor": "oneday5799",
  "resources": [],
  "controls": [],
  "presets": [
    {
      "id": "pitch-shift",
      "label": "变调",
      "description": "按半音升降调，速度不变；0 时原样输出。",
      "controls": [
        {
          "id": "semitones",
          "type": "number",
          "label": "音调",
          "description": "负值降调，正值升调",
          "defaultValue": 0,
          "unit": " 半音",
          "range": { "min": -12, "max": 12, "step": 1, "minLabel": "-12", "maxLabel": "+12" },
          "ownership": "provider"
        },
        {
          "id": "formant",
          "type": "boolean",
          "label": "保留共振峰",
          "description": "变调时保持音色不变，人声更接近原唱",
          "defaultValue": false,
          "ownership": "provider"
        }
      ]
    }
  ]
}"#;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Settings {
    pub semitones: f64,
    /// 变调时把共振峰（谱包络）留在原位。
    pub formant: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            semitones: 0.0,
            formant: false,
        }
    }
}

/// 宿主下发的预设。未选预设时宿主传空指针，Provider 只做直通。
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Preset {
    Bypass,
    Pitch(Settings),
}

impl Preset {
    pub fn settings(self) -> Settings {
        match self {
            Self::Bypass => Settings::default(),
            Self::Pitch(settings) => settings,
        }
    }
}

/// 解析 `create` / `configure` 收到的 `preset_json`。
pub fn parse_preset(json: Option<&str>) -> Result<Preset, Error> {
    let Some(json) = json.map(str::trim).filter(|json| !json.is_empty()) else {
        return Ok(Preset::Bypass);
    };
    let root: Value = serde_json::from_str(json).map_err(|_| invalid("不是合法的 JSON"))?;
    let root = root.as_object().ok_or_else(|| invalid("顶层必须是对象"))?;
    match root.get("presetId") {
        None | Some(Value::Null) => return Ok(Preset::Bypass),
        Some(Value::String(id)) if id.is_empty() => return Ok(Preset::Bypass),
        Some(Value::String(id)) if id == PRESET_ID => {}
        Some(_) => return Err(invalid("未知的 presetId")),
    }

    let mut settings = Settings::default();
    match root.get("controls") {
        None | Some(Value::Null) => {}
        Some(Value::Object(controls)) => {
            for (id, entry) in controls {
                // 宿主把值包在 {"value":…} 里；兼容裸标量。
                let value = entry
                    .as_object()
                    .and_then(|entry| entry.get("value"))
                    .unwrap_or(entry);
                match id.as_str() {
                    "semitones" => settings.semitones = semitones(value)?,
                    "formant" => {
                        settings.formant = value
                            .as_bool()
                            .ok_or_else(|| invalid("formant 必须是布尔值"))?;
                    }
                    // 其余控件名忽略：宿主保存的预设可能还带着旧版 Provider 的控件，
                    // 拒绝会让整个音效无法启用。
                    _ => {}
                }
            }
        }
        Some(_) => return Err(invalid("controls 必须是对象")),
    }
    Ok(Preset::Pitch(settings))
}

fn semitones(value: &Value) -> Result<f64, Error> {
    let semitones = value
        .as_f64()
        .filter(|semitones| semitones.is_finite())
        .ok_or_else(|| invalid("semitones 必须是有限数字"))?;
    Ok(semitones.clamp(MIN_SEMITONES, MAX_SEMITONES))
}

fn invalid(message: &str) -> Error {
    Error::InvalidPreset(message.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_preset_means_bypass() {
        for json in [
            None,
            Some(""),
            Some("  "),
            Some("{}"),
            Some(r#"{"presetId":""}"#),
        ] {
            assert_eq!(parse_preset(json), Ok(Preset::Bypass), "{json:?}");
        }
    }

    #[test]
    fn controls_default_and_overlay() {
        assert_eq!(
            parse_preset(Some(r#"{"presetId":"pitch-shift"}"#)),
            Ok(Preset::Pitch(Settings::default()))
        );
        assert_eq!(
            parse_preset(Some(
                r#"{"presetId":"pitch-shift","controls":{"semitones":{"value":-3.5},"formant":{"value":true},"legacy":{"value":1}}}"#
            )),
            Ok(Preset::Pitch(Settings {
                semitones: -3.5,
                formant: true
            }))
        );
        // 裸标量与越界钳制
        assert_eq!(
            parse_preset(Some(
                r#"{"presetId":"pitch-shift","controls":{"semitones":99}}"#
            )),
            Ok(Preset::Pitch(Settings {
                semitones: MAX_SEMITONES,
                formant: false
            }))
        );
    }

    #[test]
    fn rejects_malformed_presets() {
        for json in [
            "not json",
            "[]",
            r#"{"presetId":"other"}"#,
            r#"{"presetId":7}"#,
            r#"{"presetId":"pitch-shift","controls":[]}"#,
            r#"{"presetId":"pitch-shift","controls":{"semitones":"flat"}}"#,
            r#"{"presetId":"pitch-shift","controls":{"formant":1}}"#,
        ] {
            assert!(parse_preset(Some(json)).is_err(), "{json}");
        }
    }

    #[test]
    fn manifest_matches_what_the_host_renders() {
        let manifest: Value = serde_json::from_str(MANIFEST_JSON).expect("manifest is JSON");
        assert_eq!(manifest["schemaVersion"], 1);
        assert_eq!(manifest["resources"], serde_json::json!([]));
        let presets = manifest["presets"].as_array().expect("presets");
        assert_eq!(presets.len(), 1);
        assert_eq!(presets[0]["id"], PRESET_ID);
        let controls = presets[0]["controls"].as_array().expect("controls");
        for control in controls {
            assert_eq!(control["ownership"], "provider", "{control}");
            assert!(control["label"].as_str().is_some_and(|s| !s.is_empty()));
        }
        let range = &controls[0]["range"];
        assert!(range["min"].as_f64().unwrap() <= controls[0]["defaultValue"].as_f64().unwrap());
        assert!(range["max"].as_f64().unwrap() >= controls[0]["defaultValue"].as_f64().unwrap());
        assert!(range["step"].as_f64().unwrap() > 0.0);
    }
}
