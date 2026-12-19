# Job Search Autopilot

An n8n automation that checks job sources every morning, scores each new job against my skills with Google Gemini, logs everything to Google Sheets, and sends the good matches to Telegram with a short draft application message. It runs on **GitHub Actions**, so alerts arrive even when my PC is off. Everything uses free tiers.

> Built as a portfolio project and for my own daily job search (fresher software developer: software engineering, full stack, DevOps).

---

## What it does

1. Collects fresh jobs from **Remotive** (API) and **ITPro.lk** (RSS: software engineering, web development, DevOps/cloud).
2. Filters by keywords, removes anything already seen (the Google Sheet is the memory).
3. Scores each new job from 0 to 100 against my skills profile using **Gemini**, returning structured JSON (score, reason, missing skills).
4. Logs every scored job to **Google Sheets**.
5. For jobs with a score of **70 or more**, drafts a short application message and sends it to **Telegram**.

## Tech stack

| Area | Tool |
|---|---|
| Orchestration | n8n (self-hosted, Docker image `n8nio/n8n:3.6.5`) |
| AI | Google Gemini (free tier) via the n8n Basic LLM Chain + Structured Output Parser |
| Storage / dedupe | Google Sheets (Service Account) |
| Notifications | Telegram Bot API |
| Scheduling / hosting | GitHub Actions (cron) |
| Job sources | Remotive API, ITPro.lk RSS |

---

## Architecture

```mermaid
flowchart TD
    CRON[GitHub Actions cron<br/>09:00 Asia/Colombo] --> RUN[Start n8n container<br/>import credentials + workflow<br/>execute workflow]
    RUN --> T[1 Schedule Trigger]
    T --> R[2 Remotive HTTP]
    R --> SO[3 Split Out]
    T --> RSS1[4 ITPro RSS: software-engineering]
    T --> RSS2[5 ITPro RSS: web-development]
    T --> RSS3[6 ITPro RSS: devops-cloud]
    SO --> M[7 Merge, 4 inputs]
    RSS1 --> M
    RSS2 --> M
    RSS3 --> M
    M --> P[8 Prepare Jobs, Code]
    P --> G[9 Get Existing Jobs, Google Sheets]
    G --> D[10 Remove Seen Jobs, Code]
    D --> L[11 Limit]
    L --> AP[12 Add Profile]
    AP --> S[13 Score Job, Gemini]
    S --> C[14 Combine Result]
    C --> LOG[15 Log to Sheet]
    C --> IF{16 IF score >= 70}
    IF -->|yes| DM[17 Draft Message, Gemini]
    DM --> TG[18 Telegram]
```

### Data flow in one line

`jobs from sources → normalised → minus URLs already in the Sheet → top N → scored by Gemini → logged → good ones drafted and sent to Telegram`

### Why it runs on GitHub Actions

A self-hosted n8n only fires its schedule while it is running. To avoid keeping my PC on, a GitHub Actions workflow starts an n8n container on a fresh runner every morning, imports the workflow and credentials, runs it once, and exits.

Because the runner is thrown away after every run, **nothing is kept on it**. Memory of which jobs were already seen lives in the Google Sheet, not in n8n.

---

## Nodes: purpose and configuration

### 1. Schedule Trigger
Starts the workflow. Daily at 09:00, timezone Asia/Colombo. (On GitHub Actions the workflow is started by the CLI `n8n execute`, the cron lives in the Actions file.)

### 2. Remotive (HTTP Request)
Fetches remote software jobs.
- Method: `GET`
- URL: `https://remotive.com/api/remote-jobs?category=software-dev&limit=50`

Remotive's API rules: at most about 4 fetches a day, no more than 2 requests a minute, listings are delayed 24 hours, and the source must be credited (see Credits).

### 3. Split Out
Turns the single response (`{ jobs: [...] }`) into one item per job.
- Field to split out: `jobs`

### 4, 5, 6. ITPro RSS Read (three nodes)
One RSS Read node per category, each connected directly to the trigger so they run in parallel:
- `https://itpro.lk/rss/software-engineering/`
- `https://itpro.lk/rss/web-development/`
- `https://itpro.lk/rss/devops-cloud/`

> Lesson learned: chaining RSS nodes one after another multiplied the items (20 → 240 → 2400), because each node runs once per input item. Wiring every source to the trigger and into its own Merge input fixes this.

### 7. Merge
Combines all four sources into one list.
- Mode: Append
- Number of Inputs: 4

### 8. Prepare Jobs (Code)
Normalises both source formats into one shape, filters by keywords, strips HTML and trims descriptions so the AI prompt stays small. Source: [`code/prepare-jobs.js`](code/prepare-jobs.js)

```javascript
// Keywords that make a job relevant / irrelevant
const INCLUDE = /(software|full[\s-]?stack|back[\s-]?end|front[\s-]?end|devops|sre|site reliability|cloud engineer|platform engineer|react|node\.?js|java\b|spring|python|\.net|web developer|developer)/i;
const EXCLUDE = /(sales|marketing|account(ant|ing)|recruit|driver|nurse|teacher|customer support|service desk|help ?desk|designer|writer|content)/i;
// For remote jobs, only keep ones open to my region
const REMOTE_OK = /(anywhere|worldwide|global|asia|apac|sri lanka)/i;

const stripHtml = (s = '') =>
  String(s).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

const out = [];
const seenUrls = new Set();

for (const item of $input.all()) {
  const j = item.json;
  let job;

  if (j.company_name !== undefined || j.candidate_required_location !== undefined) {
    // Remotive item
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
    // ITPro RSS item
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

  job.description = job.description.slice(0, 1500);
  seenUrls.add(job.url);
  out.push({ json: job });
}

return out;
```

### 9. Get Existing Jobs (Google Sheets, Get row(s))
Reads the rows already logged. This is the workflow's memory.
- Authentication: **Service Account**
- Operation: Get Row(s), sheet chosen with **From list**
- Settings: **Execute Once = ON**, **Always Output Data = ON** (so a first run with an empty Sheet does not stop the workflow)

### 10. Remove Seen Jobs (Code)
Drops every job whose `url` is already in the Sheet. Source: [`code/remove-seen-jobs.js`](code/remove-seen-jobs.js)

```javascript
const seen = new Set(
  $input.all().map(i => String(i.json.url || '').trim()).filter(Boolean)
);

return $('Prepare Jobs').all().filter(
  i => !seen.has(String(i.json.url || '').trim())
);
```

### 11. Limit
Keeps only the first N new jobs per run (**8**). This protects the Gemini free-tier quota.

### 12. Add Profile (Edit Fields)
Adds a `profile` field to every job: a short text of my skills and the kind of roles I want. It contains no contact details. **The node must be named exactly `Add Profile`**, because later expressions refer to it by name.

```
Fresher software developer (Computer Engineering).
Skills: React, Node.js, Express, MongoDB, Spring Boot, React Native, Docker, Kafka basics, Git.
Looking for: software engineer, full stack, DevOps (entry level / intern / junior).
```
*(Edit this to match your own skills.)*

### 13. Score Job (Basic LLM Chain + Gemini Chat Model + Structured Output Parser)
Asks Gemini to rate the job against the profile. Prompt in [`prompts/score-job.txt`](prompts/score-job.txt).
- Source for Prompt: **Define below**; the prompt goes in the *Prompt (User Message)* box as an expression
- Chat model: Google Gemini, temperature `0.2`
- Require Specific Output Format: ON, parser = **Structured Output Parser**, *Generate From JSON Example*:
  ```json
  {"score": 85, "reason": "Short explanation", "missing_skills": ["Kubernetes"]}
  ```
- Node settings: Batching, 1 item per batch with a **13000 ms** delay (Gemini free tier: 5 requests per minute), Retry On Fail with Max Tries 2

Prompt (summary of the rules the model follows):
```
You are a recruiter screening jobs for a fresher software developer.
Profile: {{ $json.profile }}

Job:
Title: {{ $json.title }}
Company: {{ $json.company }}
Location: {{ $json.location }}
Description: {{ $json.description }}

Score 0-100 for how well this job fits the profile.
- 80-100: entry level / intern / junior and mostly matching skills
- 60-79: partial match
- below 60: wrong level, wrong field, or needs several years of production experience
Return JSON only: score, reason (one sentence), missing_skills (array, empty if none).
```

### 14. Combine Result (Edit Fields)
The LLM chain returns only its own output, so this node re-attaches the job details and builds the row to log.

| Field | Expression |
|---|---|
| date | `{{ $now.toFormat('yyyy-MM-dd') }}` |
| source | `{{ $('Add Profile').item.json.source }}` |
| title | `{{ $('Add Profile').item.json.title }}` |
| company | `{{ $('Add Profile').item.json.company }}` |
| location | `{{ $('Add Profile').item.json.location }}` |
| url | `{{ $('Add Profile').item.json.url }}` |
| score | `{{ $json.output.score }}` |
| reason | `{{ $json.output.reason }}` |
| missing_skills | `{{ ($json.output.missing_skills \|\| []).join(', ') \|\| 'none' }}` |
| status | `{{ $json.output.score >= 70 ? 'alerted' : 'low score' }}` |

### 15. Log to Sheet (Google Sheets, Append Row)
Appends every scored job (good or not). This is what stops the same job being scored again tomorrow. Mapping: *Map Automatically*.

Sheet headers (row 1, exactly): `source, title, company, location, url, score, reason, missing_skills, status, date`

### 16. IF Good Match
Condition: `score` (number) is greater than or equal to `70`. True branch continues to the draft.

### 17. Draft Message (Basic LLM Chain + Gemini Chat Model)
Writes a short, specific application message for the matching job. Prompt in [`prompts/draft-message.txt`](prompts/draft-message.txt).

```
Write a short (under 90 words) message from a fresher developer to the hiring team for this job.
Mention one or two relevant skills from the profile. Be specific, polite, no clichés.
Sign off as <YOUR NAME>.

Profile: {{ $('Add Profile').item.json.profile }}
Job: {{ $json.title }} at {{ $json.company }}
Why it matches: {{ $json.reason }}
```
Same batching as Score Job (13000 ms delay), because it uses the same model quota.

### 18. Telegram (Send Message)
Sends the alert to my chat.
- Chat ID: `{{ $env.YOUR_CHAT_ID }}`
- Append n8n Attribution: **OFF**
- Text:
```
🔔 New job match ({{ $('Combine Result').item.json.score }}/100)
{{ $('Combine Result').item.json.title }} — {{ $('Combine Result').item.json.company }}
📍 {{ $('Combine Result').item.json.location }} · {{ $('Combine Result').item.json.source }}
Why: {{ $('Combine Result').item.json.reason }}
Missing: {{ $('Combine Result').item.json.missing_skills }}
🔗 {{ $('Combine Result').item.json.url }}

✍️ Draft message:
{{ $json.text }}
```

---

## GitHub Actions setup

File: [`.github/workflows/job-autopilot.yml`](.github/workflows/job-autopilot.yml)

| Step | What it does |
|---|---|
| Trigger | `cron: "30 3 * * *"` (= 09:00 Asia/Colombo) and manual `workflow_dispatch` |
| Build credentials | `scripts/make-credentials.js` reads the credential references in the workflow JSON and fills them with values from GitHub secrets, writing a temporary `credentials.json` |
| Pull image | `docker.n8n.io/n8nio/n8n:3.6.5` |
| Initialise n8n | Starts n8n once so it creates its database and encryption key, then stops it |
| Import | `n8n import:credentials` and `n8n import:workflow` |
| Execute | `n8n execute --id=<workflow id>` |
| Cleanup | Deletes `credentials.json` |

### Required GitHub secrets (Settings → Secrets and variables → Actions)

| Secret | Purpose |
|---|---|
| `N8N_ENCRYPTION_KEY` | Random 64-character hex string used by n8n to encrypt credentials |
| `TELEGRAM_BOT_TOKEN` | Token from @BotFather |
| `TELEGRAM_CHAT_ID` | My Telegram chat ID |
| `GEMINI_API_KEY` | Free key from Google AI Studio |
| `GOOGLE_SA_EMAIL` | Service account email |
| `GOOGLE_SA_PRIVATE_KEY` | `private_key` value from the service account JSON (keep the `\n` sequences) |

Generate the encryption key with:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Google Sheets access
Create a Google Cloud service account, enable the Google Sheets API, and **share the Sheet with the service account's email as Editor**. A service account is used instead of OAuth because OAuth tokens in testing mode expire in about 7 days, which would silently break a scheduled job.

---

## Running locally

```bash
cp .env.example .env     # add YOUR_CHAT_ID, N8N_ENCRYPTION_KEY
docker compose up -d     # open http://localhost:5678
```
Import `workflow/job-search-autopilot.json`, then create the three credentials (Gemini, Telegram, Google Service Account) in the UI.

> Do not leave the workflow *published* locally while GitHub Actions is also running it, or you will get duplicate alerts.

---

## Design decisions and assumptions

- **The Google Sheet is the memory.** The runner is ephemeral, so deduplication compares job URLs against the Sheet rather than keeping state in n8n.
- **Everything runs on free tiers.** n8n self-hosted, GitHub Actions, Gemini free tier, Sheets, Telegram.
- **Gemini free-tier limits drive the design.** The free tier has a per-minute limit (5 requests) and a per-day limit (20 requests per model at the time of writing). So: the Limit node caps jobs per run, scoring is spaced out with a batch delay, retries are kept low (each retry is another request), and the keyword filter runs *before* the AI so no quota is wasted on irrelevant jobs.
- **AI scoring is advisory.** It is a first filter. I read the job and decide myself. Nothing is applied to automatically.
- **Structured output.** The score is parsed from JSON through a Structured Output Parser, so the IF node and the Sheet always receive a number.
- **No personal contact details are sent to the model.** The profile contains skills only.
- **Respect for sources.** Remotive's rate limits and attribution rule are followed. Job sites without a public API or RSS feed are not scraped.
- **GitHub Actions timing.** Scheduled runs can start up to about 30 minutes late, and in a public repo scheduled workflows are paused after about 60 days without repository activity.
- **Secrets stay out of the repo.** They live in GitHub secrets, `credentials.json` is created at run time and deleted, and `.env` is git-ignored.

## Known limitations

- Free-tier Gemini quota means only a few jobs can be scored per day (batch scoring would reduce this).
- Only two sources so far. Adding Sri Lankan portals needs a check of each site's robots.txt and terms first.
- Scores depend on the model and the profile text, so they vary a little between runs.

## Ideas for next steps

- Score several jobs in one Gemini request (1 call per run instead of 8).
- Error-alert workflow: Error Trigger → Telegram message when a run fails.
- More sources and an email alert as a second channel.

---

## Repository structure

```
.
├── .github/workflows/job-autopilot.yml   # schedule + run n8n on GitHub Actions
├── code/
│   ├── prepare-jobs.js                   # node 8
│   └── remove-seen-jobs.js               # node 10
├── prompts/
│   ├── score-job.txt                     # node 13
│   └── draft-message.txt                 # node 17
├── scripts/make-credentials.js           # builds credentials.json from secrets
├── workflow/job-search-autopilot.json    # exported n8n workflow
├── docker-compose.yml                    # local n8n
├── .env.example
└── README.md
```

## Screenshots

*(Add: workflow canvas, the Google Sheet with scored jobs, a Telegram alert, a successful GitHub Actions run. Remove personal data first.)*

## Credits

Remote job data from [Remotive](https://remotive.com). Local jobs from [ITPro.lk](https://itpro.lk).


## REST APIs are used


This project consumes several REST APIs and one RSS feed.

| Where | API | How it is used |
|---|---|---|
| Node 2, Remotive | Remotive REST API | HTTP `GET` to `https://remotive.com/api/remote-jobs?category=software-dev&limit=50`. The JSON response contains a `jobs` array. This is the only call configured by hand with the HTTP Request node. |
| Nodes 13 and 17, Gemini | Google Generative Language API (`generativelanguage.googleapis.com`) | Sent through n8n's Gemini Chat Model node, authenticated with an API key. Free-tier rate limits (HTTP 429) shaped the design: a per-run job cap, spaced-out requests and low retry counts. |
| Nodes 9 and 15, Google Sheets | Google Sheets API | Reads existing jobs and appends new rows through n8n's Google Sheets node, authenticated with a service account. |
| Node 18, Telegram | Telegram Bot API | Sends alerts through n8n's Telegram node, authenticated with a bot token. |
| Nodes 4, 5 and 6, ITPro.lk | RSS (XML), not REST | Read with n8n's RSS Read node. |

Skills this demonstrates: consuming REST APIs, working with JSON responses, API key, service-account and bot-token authentication, and handling rate limits (HTTP 429).