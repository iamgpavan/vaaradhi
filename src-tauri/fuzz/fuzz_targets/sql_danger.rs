#![no_main]
libfuzzer_sys::fuzz_target!(|data: &[u8]| vaaradhi_fuzz::sql_danger(data));
