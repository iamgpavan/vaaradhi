#![no_main]
libfuzzer_sys::fuzz_target!(|data: &[u8]| vaaradhi_fuzz::import_json(data));
