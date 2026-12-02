-- Native ringing on iPhone (phase 3).
--
-- An iPhone build with CallKit registers a second push token, a VoIP one
-- (PushKit), used only for incoming calls: they ring on the iPhone's own call
-- screen with its ringtone. Every other notification keeps the ordinary "ios"
-- token, since iOS ends an app that gets a VoIP push it doesn't report as a call.
alter table public.device_tokens drop constraint if exists device_tokens_platform_check;
alter table public.device_tokens add constraint device_tokens_platform_check
  check (platform in ('android', 'ios', 'voip'));
