fn main() {
    dolina_gpui::task::install(&[dolina_zentao_ui::LAYOUT]);
    dolina::run_with_adapters(&[], &[], &[dolina_zentao::ADAPTER]);
}
