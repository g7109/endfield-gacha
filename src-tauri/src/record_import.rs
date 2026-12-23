use crate::metadata::{read_import_metadata, write_bytes_atomic};
use crate::{
    compare_seqid, get_record_path, is_digits_only, lock_record_write, read_config, value_to_seqid,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tauri::command;

fn is_bound_account(user: &Value, key: &str) -> bool {
    let uid = user["uid"].as_str().unwrap_or_default();
    let role = user["roleId"]["roleId"].as_str().unwrap_or_default();
    if !is_digits_only(uid) || !is_digits_only(role) || user["source"] == "log" {
        return false;
    }
    let composite = format!("{uid}_{role}");
    let configured = user["key"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(&composite);
    key == configured && (key == composite || key == uid)
}

fn account_path(key: &str) -> Result<PathBuf, String> {
    let config = read_config()?;
    let users = config["users"].as_array().ok_or("请先在应用中添加账号")?;
    if users.iter().filter(|u| is_bound_account(u, key)).count() != 1 {
        return Err("目标账号不存在或无法唯一匹配，请重新选择文件".into());
    }
    get_record_path(key)
}

struct Snapshot {
    data: Value,
    bytes: Vec<u8>,
    revision: String,
}

fn snapshot(key: &str, path: &Path) -> Result<Snapshot, String> {
    // 普通展示流程会把损坏的文件当空数据读取。导入必须严格校验，避免覆盖原始内容。
    let (mut data, bytes) = match fs::read(path) {
        Ok(bytes) => {
            let data: Value = serde_json::from_slice(&bytes)
                .map_err(|_| "本地抽卡记录文件已损坏，已停止导入")?;
            if data.get("character").is_none() && data.get("weapon").is_none() {
                return Err("本地抽卡记录文件格式异常，已停止导入".into());
            }
            (data, bytes)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => (json!({}), Vec::new()),
        Err(e) => return Err(format!("无法读取本地抽卡记录：{e}")),
    };
    for kind in ["character", "weapon"] {
        if data.get(kind).is_none() {
            data[kind] = json!({});
        }
    }
    // 绑定账号及原文件内容；即使两个账号都没有记录，也不能混用预览。
    let hash = Sha256::new()
        .chain_update(key)
        .chain_update([0])
        .chain_update(&bytes);
    Ok(Snapshot {
        revision: format!("{:x}", hash.finalize()),
        data,
        bytes,
    })
}

// 同一类记录的序号跨卡池递增，干员和武器各自编号。保留字符串以免大整数精度丢失。
fn index_records(groups: &Value) -> Result<HashMap<String, (&str, &Value)>, String> {
    let mut index = HashMap::new();
    for (pool, list) in groups.as_object().ok_or("记录分组格式异常")? {
        for item in list.as_array().ok_or("卡池记录格式异常")? {
            let seq = item
                .get("seqId")
                .and_then(value_to_seqid)
                .filter(|id| is_digits_only(id))
                .ok_or("抽卡记录序号无效")?;
            let id = seq.trim_start_matches('0');
            if id.is_empty() || index.insert(id.to_owned(), (pool.as_str(), item)).is_some() {
                return Err(format!("抽卡记录序号 {seq} 无效或重复，已停止导入"));
            }
        }
    }
    Ok(index)
}

#[command]
pub fn read_import_context(uid: String) -> Result<Value, String> {
    let path = account_path(&uid)?;
    let Snapshot { data, revision, .. } = snapshot(&uid, &path)?;
    index_records(&data["character"])?;
    index_records(&data["weapon"])?;
    Ok(json!({
        "revision": revision,
        "character": data["character"],
        "weapon": data["weapon"],
        "metadata": read_import_metadata()?,
    }))
}

fn commit_import(
    key: &str,
    path: &Path,
    revision: &str,
    character: Value,
    weapon: Value,
) -> Result<(), String> {
    let mut current = snapshot(key, path)?;
    if current.revision != revision {
        return Err("预览后本地记录已变化，请重新选择文件并核对".into());
    }

    let mut changed = false;
    for (kind, records) in [("character", character), ("weapon", weapon)] {
        let old = index_records(&current.data[kind])?;
        let merged = index_records(&records)?;
        if old.iter().any(|(id, row)| merged.get(id) != Some(row)) {
            return Err("导入会修改已有抽卡记录，已停止写入".into());
        }
        if old.len() == merged.len() {
            continue;
        }
        let max = merged
            .keys()
            .max_by(|a, b| compare_seqid(a, b))
            .cloned()
            .unwrap_or_default();
        current.data[format!("{kind}_max_seqid")] = Value::String(max);
        current.data[kind] = records;
        changed = true;
    }
    if !changed {
        return Ok(());
    }
    let output = serde_json::to_vec_pretty(&current.data).map_err(|e| e.to_string())?;
    if !current.bytes.is_empty() {
        write_bytes_atomic(&path.with_extension("json.bak"), &current.bytes)
            .map_err(|e| format!("无法备份原记录，已停止导入。{e}"))?;
    }
    write_bytes_atomic(path, &output)
}

#[command]
pub fn apply_record_import(
    uid: String,
    revision: String,
    character: Value,
    weapon: Value,
) -> Result<(), String> {
    let _guard = lock_record_write()?;
    let path = account_path(&uid)?;
    commit_import(&uid, &path, &revision, character, weapon)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_bound_account_keys() {
        let mut user = json!({"uid": "123", "roleId": {"roleId": "456"}});
        assert!(is_bound_account(&user, "123_456"));
        assert!(!is_bound_account(&user, "123_999"));
        for key in ["system_cn", "../123_456", "poolInfo", "123_789"] {
            user["key"] = json!(key);
            assert!(!is_bound_account(&user, key));
        }
        user["key"] = json!("123_456");
        user["source"] = json!("log");
        assert!(!is_bound_account(&user, "123_456"));
    }

    #[test]
    fn duplicate_ids_in_different_pools_are_rejected() {
        let records = json!({"a": [{"seqId": "001"}], "b": [{"seqId": 1}]});
        assert!(index_records(&records).is_err());
        assert!(index_records(&json!({"a": [null]})).is_err());
        assert!(index_records(&json!({"a": {}})).is_err());
    }

    #[test]
    fn both_categories_are_committed_together_with_backup() {
        let dir = std::env::temp_dir().join(format!("endfield-import-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let key = "123_456";
        let path = dir.join("123_456.json");
        let backup = path.with_extension("json.bak");
        let empty = snapshot(key, &path).unwrap();
        assert_ne!(empty.revision, snapshot("123_789", &path).unwrap().revision);

        fs::write(&path, b"broken").unwrap();
        assert!(snapshot(key, &path).is_err());
        let gift = json!({"seqId":"2", "kind":"gift_intel_book"});
        let original = json!({
            "character": {"a": [gift]}, "weapon": {"b": [{"seqId": "1"}]},
            "character_rerun_info": {"special": 7}, "extra": true
        });
        let bytes = serde_json::to_vec(&original).unwrap();
        fs::write(&path, &bytes).unwrap();
        let revision = snapshot(key, &path).unwrap().revision;
        let chars = json!({"a": [{"seqId": "10"}, gift]});
        let weapons = json!({"b": [{"seqId": "10"}, {"seqId": "1"}]});
        let commit = |a: &Value, b: &Value| {
            commit_import(key, &path, &revision, a.clone(), b.clone())
        };
        assert!(commit(&chars, &json!({})).is_err());
        assert!(commit(&json!({"a": [{"seqId": "2"}]}), &weapons).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert!(!backup.exists());

        fs::create_dir(&backup).unwrap();
        assert!(commit(&chars, &weapons).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        fs::remove_dir(&backup).unwrap();

        commit(&chars, &weapons).unwrap();
        assert!(commit(&chars, &weapons).is_err()); // 同一预览不可重复提交
        let saved = snapshot(key, &path).unwrap();
        let result = saved.data;
        assert_eq!(result["character"], chars);
        assert_eq!(result["weapon"], weapons);
        assert_eq!(result["character_max_seqid"], "10");
        assert_eq!(result["weapon_max_seqid"], "10");
        assert_eq!(result["character_rerun_info"]["special"], 7);
        assert_eq!(result["extra"], true);
        // 重新预览同一批数据，不能覆写最初的备份。
        commit_import(key, &path, &saved.revision, chars, weapons).unwrap();
        assert_eq!(fs::read(&backup).unwrap(), bytes);
        fs::remove_file(backup).unwrap();
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
