-- Releases version 1.4 of the creator consent wording (C1, C2), which goes with the Creator Publishing Agreement. Without this row the
-- database refuses every consent that names it (20261226130000), so apply this BEFORE the code with consent.text_version v1.4 is deployed.
-- v1.1 stays: consents given under it stay valid. Safe to apply twice.
insert into public.consent_wordings (version) values ('v1.4') on conflict (version) do nothing;
