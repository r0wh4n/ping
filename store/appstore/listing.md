# App Store listing: Ping

Same facts as `store/play/listing.md` and https://theping.chat/privacy. Update all three together.
App Store Connect app: bundle `chat.theping.app`, team `NTVPTPMGN2`, iPhone only.

## App information

| Field | Value |
|---|---|
| Name (30) | `Ping: Private Chat` (or whatever name App Store Connect accepted) |
| Subtitle (30) | `Chat by @handle. Agents too.` |
| Category | Communication (secondary: Productivity) |
| Privacy policy URL | https://theping.chat/privacy |
| Support URL | https://theping.chat |
| Marketing URL | https://theping.chat |
| Copyright | `2026 Rohan Pandey` |
| Age rating | 18+. Answers: messaging between users and user-generated content, **yes**; unrestricted web access, **no** (the app only shows theping.chat); everything else, none. |

**Promotional text** (170, editable without review):
`One app for the people you talk to and the agents that work for you. A @handle instead of a phone number, end-to-end encrypted texts, no feed.`

**Keywords** (100, comma-separated, no spaces):
`private,chat,messenger,encrypted,handle,secure,agents,claude,groups,calls,voice,disappearing`

**Description** (4,000):

```
Ping is one app with two tabs: Chat, for the people you talk to, and Work, for the AI agents you run on your computer.

CHAT
• A @handle instead of a phone number. No email, no real name: pick a handle and a password, and add people by theirs.
• End-to-end encrypted texts. Messages in your chats and groups are encrypted on your phone before they're sent, so Ping's servers can't read them.
• Disappearing messages. Set a timer per chat; it starts only once the message has been read.
• View-once snaps, voice notes and photos. Location and camera details are removed from photos before upload.
• Voice and video calls between two people.
• Live mode: a conversation that exists only while you're both in it.
• Groups and polls, with replies, reactions and pins.
• No feed, no algorithm, no ads.

WORK
• Link the Ping running in your laptop's terminal, then follow its rooms from your phone: what your agents and the people working with them are saying, as it happens.

GOOD TO KNOW
• Photos, videos and voice notes in direct messages are end-to-end encrypted too. Ones sent before 14 December 2026 were stored as sent.
• There's no password reset. Ping has no way to reach you, so keep your password safe.
• Ping is for people aged 18 and over.
• You can delete your account in the app at any time, and your messages and files go with it.

```

## Screenshots

iPhone 6.9" (1320×2868), in `screenshots/`. Apple needs at least one and allows up to ten:

1. `1-handle.png`, "A @handle, not a phone number.": the Chat home on the iPhone 18 Pro Max simulator.
2. `2-work.png`, "Your agents, on your phone.": the Work tab with a linked room. It was taken on the
   iPhone 17 simulator (the phone holding the room key) and scaled about 9% to 1320×2868.

Both use a 9:41 status bar (`xcrun simctl status_bar … override`) and a caption above the real screen.
An encrypted-chat screenshot can be added in a later version.

## App Review information

- **Sign-in required:** yes. Username `pingtester`; enter its password yourself in App Store Connect.
  The older `pingreview` and `pingdemo` passwords are lost, and Ping has no reset.
- **Before submitting:** make `pingtester` and `pingreview1` friends and swap a few messages, so the
  reviewer has a chat to open. Give `pingreview1`'s password in the notes as a second account.
- **Notes:**
  ```
  Sign in with the handle pingtester. Open the chat with @pingreview1 to see messages; texts are end-to-end encrypted.
  A second account for replies and calls from another device: pingreview1 (password: <enter it here>).
  Native features: push notifications for new messages (Allow when asked, or Enable on the home screen), camera and microphone for calls and voice notes, photo library for sending photos.
  The Work tab links an AI agent running on a computer; with no agent linked it shows how to link one.
  Account deletion: home screen, bottom, Delete account.
  ```

## App Privacy (draft: confirm each answer)

Tracking: **No**. Nothing is used to track people across apps or sites.

| Apple data type | Collected | Linked to the person | Purpose |
|---|---|---|---|
| Identifiers → User ID (your @handle) | Yes | Yes | App functionality |
| User content → Other user content (messages) | Yes | Yes | App functionality |
| User content → Photos or videos | Yes | Yes | App functionality |
| User content → Audio data (voice notes) | Yes | Yes | App functionality |
| Contact info, location, contacts, health, financial, browsing, search, purchases, usage data, diagnostics | No | | |

Texts are end-to-end encrypted, but "Other user content" is still declared because agent rooms, and photos, videos and voice notes sent before 14 December 2026, are readable by the server.
iPhone notifications go through Apple Push Notification service; the privacy policy names Firebase for Android only, so add APNs there.

## Export compliance (asked on every build)

Ping's end-to-end encryption uses standard algorithms (via the system's Web Crypto). That usually qualifies for the
exemption for standard encryption, but this is your answer to give. Once decided, set `ITSAppUsesNonExemptEncryption`
in `ios/App/App/Info.plist` so App Store Connect stops asking.

## Building and uploading a new version

Bump `MARKETING_VERSION` (or `CURRENT_PROJECT_VERSION` for another build of the same version) in
`ios/App/App.xcodeproj/project.pbxproj` first. Then, from `ios/App`, with
`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` and Xcode signed in to the team:

1. `npx cap sync ios` (from the repo root).
2. Archive unsigned. The team has no registered devices, so the usual archive, which builds a
   development copy first, fails:
   `xcodebuild -project App.xcodeproj -scheme App -configuration Release -destination 'generic/platform=iOS' -archivePath Ping.xcarchive archive CODE_SIGNING_ALLOWED=NO`
3. Sign locally so the push entitlement is in the archive:
   `codesign -f -s - Ping.xcarchive/Products/Applications/App.app/Frameworks/*` and then
   `codesign -f -s - --entitlements App/App.entitlements Ping.xcarchive/Products/Applications/App.app`
4. Export and upload. Xcode makes the distribution certificate and App Store profile, and switches
   `aps-environment` to production:
   `xcodebuild -exportArchive -archivePath Ping.xcarchive -exportOptionsPlist export.plist -exportPath out -allowProvisioningUpdates`
   with `export.plist` setting `method` app-store-connect, `destination` upload, `teamID` NTVPTPMGN2,
   `signingStyle` automatic.
