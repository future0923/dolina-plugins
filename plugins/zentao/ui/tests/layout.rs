//! In-memory checks. No App, service, saved site, credentials or model.
use gpui_kit::{IntoElement, div};
use dolina_gpui::task::{self, Connection, Contribution, Detail, Entry, Screenshots};
use dolina_zentao::ADAPTER;
use dolina_zentao_ui::LAYOUT;

#[test]
fn only_mount_one_approved_adapter_for_the_installed_source() {
    const DUPLICATE: Contribution = Contribution {
        adapter: dolina_gpui::sdk::tasks::Registration {
            plugin: "example.duplicate",
            ..ADAPTER
        },
        ..LAYOUT
    };
    task::install(&[LAYOUT, DUPLICATE, DUPLICATE]);
    for digest in ADAPTER.fingerprints {
        let key = format!("{}:{digest}:5", ADAPTER.revision);
        assert!(task::find(ADAPTER.plugin, ADAPTER.source, &key).is_some());
        assert!(task::find("other", ADAPTER.source, &key).is_none());
        assert!(task::find(ADAPTER.plugin, "other", &key).is_none());
        assert!(task::find("example.duplicate", ADAPTER.source, &key).is_none());
        assert!(task::find(ADAPTER.plugin, ADAPTER.source, &format!("other:{digest}:5")).is_none());
    }
    assert!(
        task::find(
            ADAPTER.plugin,
            ADAPTER.source,
            &format!("{}:stale:1", ADAPTER.revision)
        )
        .is_none()
    );
    assert!(task::find(ADAPTER.plugin, ADAPTER.source, "").is_none());
}

#[test]
fn connection_gets_only_declared_field_ids() {
    for editing in [false, true] {
        let form = LAYOUT.layout.connection(Connection {
            title: "Tracker",
            editing,
            keychain: false,
            field_ids: &["secret", "extension", "url", "account"],
        });
        assert_eq!(form.order, ["url", "account", "secret"]);
        assert!(!form.intro.is_empty());
    }
}

#[test]
fn detail_includes_dynamic_sections_history_and_partial_image_status() {
    let example = || Entry {
        id: "40",
        kind: "bug",
        kind_label: "Bug",
        title: "Offline example",
        status: "已关闭",
        severity: "严重",
        updated: "12-01",
        outside_inbox: true,
        mono: "Monospace".into(),
    };
    assert_eq!(LAYOUT.layout.row(example()).len(), 2);
    for narrow in [false, true] {
        let base = || Detail {
            width: if narrow { 480. } else { 1024. },
            narrow,
            in_project: true,
            entry: example(),
            cached: false,
            actions: div().into_any_element(),
            fields: &[],
            sections: &[],
            history: &[],
            screenshots: None,
        };
        let count = LAYOUT.layout.detail(base()).len();
        let extra = LAYOUT.layout.detail(Detail {
            cached: true,
            fields: &[
                ("关闭信息".into(), "已解决".into()),
                ("产品".into(), "A".into()),
            ],
            sections: &[("描述".into(), "B".into()), ("验收标准".into(), "C".into())],
            history: &["created".into()],
            screenshots: Some(Screenshots {
                provider: "Tracker",
                count: 2,
                missing: true,
                loading: None,
                thumbnails: vec![div().into_any_element()],
            }),
            ..base()
        });
        // Cached message, closure, fields, two sections, attachments and history.
        assert_eq!(extra.len(), count + 7);
    }
}
