# Putting Sutra on Google Play

Installed from the Play Store, Sutra needs no "Allow restricted settings" step, and payment apps have no reason to treat its bubble as coming from an unknown app.

## Build

```bash
cd frontend && npm run build && npx cap sync android
cd android && ./gradlew bundleRelease   # app/build/outputs/bundle/release/app-release.aab
```

Raise `versionCode` in `android/app/build.gradle` for every upload. The upload key and its password are in `~/.sutra-signing/` on the Mac that made it. **Back that folder up**; it must never be committed.

## First upload: internal testing (up to 100 people, usually live within minutes)

1. play.google.com/console → **Create app**: Sutra, App, Free. Accept the declarations.
2. **Testing → Internal testing → Testers**: make a list with your own Google account.
3. **Create new release**: accept Play App Signing, upload the `.aab`, save, roll out.
4. Copy the tester link, open it on the phone, accept, install from the Play Store.

The Play version is signed with a different key from the APK, so **uninstall the old Sutra first**. That deletes what's on the phone: send waiting recordings to the computer and export a backup (Settings → Backup & restore) before.

## What Google asks (App content)

**Privacy policy:** a public link to `docs/legal/android-privacy.md` with the contact address filled in.

**Accessibility declaration** (`isAccessibilityTool` is not set: Sutra is for everyone, not only for people with disabilities)
- Why: *App functionality.*
- Description: "Sutra types what the user says into the text field they have open. The service detects that an editable field and the keyboard are open, shows a microphone button, and inserts the dictated text at the cursor. It does not collect or store screen content and performs no actions on its own."
- Collects personal data through the API: *No.* (Dictated audio comes from the microphone, only after the user taps the bubble.)
- Video: open the app → the "Speak instead of typing" screen, with all its text visible → **Not now**, then open it again from Settings → Voice typing → **Agree and turn on** → turn it on → dictate into a message.

**Foreground service (microphone):** "Records a conversation the user started, with the screen off. If interrupted, part of the conversation is lost." Video: press Record, turn the screen off, stop.

**Data safety:** audio (voice recordings): collected, for app functionality, encrypted in transit, optional. Shared with Deepgram for transcription at the user's direction. No ads, no tracking.

## Going public

A personal developer account made after 13 November 2023 first needs a closed test with at least 12 testers for 14 days in a row. Then apply for production on the dashboard.
