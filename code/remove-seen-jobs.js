// Node 10: Remove Seen Jobs (Code node)
// Mode: "Run Once for All Items", Language: JavaScript
// Input: rows from the Google Sheet (node 9, "Get Existing Jobs")
// Output: only the jobs from "Prepare Jobs" whose url is NOT already in the Sheet

const seen = new Set(
  $input
    .all()
    .map(i => String(i.json.url || '').trim())
    .filter(Boolean) // an empty Sheet gives one empty item; ignore it
);

return $('Prepare Jobs')
  .all()
  .filter(i => !seen.has(String(i.json.url || '').trim()));