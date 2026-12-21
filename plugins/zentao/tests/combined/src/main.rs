fn main() {
    dolina_gpui::task::install(&[dolina_zentao_ui::LAYOUT]);
    dolina::run_with_adapters(&[], &[testlab_ui::SURFACE], &[dolina_zentao::ADAPTER]);
}
