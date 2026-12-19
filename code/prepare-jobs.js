// Node 8: Prepare Jobs (Code node)
// Mode: "Run Once for All Items", Language: JavaScript
// Input: merged items from Remotive (Split Out) and the three ITPro RSS feeds
// Output: one normalised item per relevant job:
//   { source, title, company, location, url, description }

// Words that make a job relevant / irrelevant (edit to taste)
const INCLUDE = /(software|full[\s-]?stack|back[\s-]?end|front[\s-]?end|devops|sre|site reliability|cloud engineer|platform engineer|react|node\.?js|java\b|spring|python|\.net|web developer|developer)/i;
const EXCLUDE = /(sales|marketing|account(ant|ing)|recruit|driver|nurse|teacher|customer support|service desk|help ?desk|designer|writer|content)/i;

// For remote jobs, only keep ones open to my region
const REMOTE_OK = /(anywhere|worldwide|global|asia|apac|sri lanka)/i;

// Remove HTML tags and extra whitespace
const stripHtml = (s = '') =>
  String(s)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const out = [];
const seenUrls = new Set(); // avoid duplicates inside this run

for (const item of $input.all()) {
  const j = item.json;
  let job;

  if (j.company_name !== undefined || j.candidate_required_location !== undefined) {
    // ---- Remotive item ----
    job = {
      source: 'Remotive',
      title: j.title || '',
      company: j.company_name || '',
      location: j.candidate_required_location || 'Remote',
      url: j.url || '',
      description: stripHtml(j.description),
    };
    if (job.location && !REMOTE_OK.test(job.location)) continue;
  } else {
    // ---- ITPro.lk RSS item ----
    job = {
      source: 'ITPro.lk',
      title: j.title || '',
      company: j.creator || '',
      location: 'Sri Lanka',
      url: j.link || '',
      description: stripHtml(j.contentSnippet || j.content),
    };
  }

  const text = `${job.title} ${job.description}`;

  if (!job.url || seenUrls.has(job.url)) continue;
  if (!INCLUDE.test(text) || EXCLUDE.test(job.title)) continue;

  job.description = job.description.slice(0, 1500); // keep the AI prompt small
  seenUrls.add(job.url);
  out.push({ json: job });
}

return out;