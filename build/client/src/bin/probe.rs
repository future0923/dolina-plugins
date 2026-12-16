// Only executed on modules built from this checkout on the CI runner.
use dolina_desktop_sdk::desktop;
fn main() {
    let mut count = 0;
    for arg in std::env::args_os().skip(1) {
        let library = Box::leak(Box::new(unsafe { libloading::Library::new(arg).unwrap() }));
        let exports = unsafe {
            let entry = library.get::<desktop::Entry>(desktop::SYMBOL).unwrap();
            assert!(entry(std::ptr::null()).is_null());
            entry(desktop::runtime()).as_ref().unwrap()
        };
        if count == 0 {
            let [task] = exports.tasks else { panic!("missing ZenTao task") };
            assert_eq!(task.adapter.plugin, "example.zentao");
            assert_eq!(task.adapter.source, "zentao");
            let _session = (task.adapter.create)();
        } else {
            let [surface] = exports.surfaces else { panic!("missing Test Lab page") };
            assert_eq!(surface.plugin, "testlab.mobile");
            assert_eq!(surface.server, "testlab");
            assert_eq!(surface.page, "reports");
        }
        count += 1;
    }
    assert_eq!(count, 2);
}
