# Uninstall

Removing the app leaves your profiles and stored passwords behind. Delete them too if you don't plan to reinstall.

1. Remove the app:
   - **macOS:** delete `/Applications/Vaaradhi.app`, or run `brew uninstall vaaradhi`.
   - **Windows:** **Settings**, **Apps**, **Installed apps**, then **Vaaradhi**, **Uninstall**.
   - **Linux:** `sudo apt remove vaaradhi` or `sudo dnf remove vaaradhi`, or delete the AppImage.
2. Delete the data folder listed in [Your data and privacy](./privacy#where-data-lives).
3. Delete the stored passwords for the service `com.vaaradhi.app`:
   - **macOS:** in **Keychain Access**, search for `com.vaaradhi.app` and delete the items.
   - **Windows:** in **Credential Manager**, under **Windows Credentials**, remove the entries for `com.vaaradhi.app`.
   - **Linux:** in your keyring app (such as Seahorse or KWalletManager), remove the entries for `com.vaaradhi.app`.
