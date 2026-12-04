// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // A release build on Windows has no console of its own: borrow the terminal's,
    // so `vaaradhi --version` / `vaaradhi update` print where they were typed.
    #[cfg(windows)]
    if std::env::args().len() > 1 {
        use windows::Win32::System::Console::{ATTACH_PARENT_PROCESS, AttachConsole};
        // SAFETY: no preconditions; fails harmlessly when there is no parent console.
        let _ = unsafe { AttachConsole(ATTACH_PARENT_PROCESS) };
    }
    if let Some(code) = vaaradhi_lib::cli() {
        std::process::exit(code);
    }
    vaaradhi_lib::run()
}
