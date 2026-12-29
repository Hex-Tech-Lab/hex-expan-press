-- Closes the storage folder review-pdfs. Its rule let every signed-in account read every file in it, also those of another creator.
-- Nothing reads the folder any more: the review page serves the release file itself, through the server (PR 242).
-- No file is deleted. The server's own key does not need a rule. Safe to repeat, also where the rule never existed (the test database).
-- The way back: create policy "creators sign review pdfs" on storage.objects for select to authenticated using (bucket_id = 'review-pdfs');
drop policy if exists "creators sign review pdfs" on storage.objects;
