use dolina_desktop_sdk::desktop;
fn main() {
    let runtime = desktop::runtime();
    std::hint::black_box(runtime);
    dolina::run(&[]);
}
