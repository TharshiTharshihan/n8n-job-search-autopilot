const fs = require('fs');

const wf = JSON.parse(fs.readFileSync('workflow/job-search-autopilot.json', 'utf8'));

const need = (name) => {
  if (!process.env[name]) throw new Error(`Missing secret: ${name}`);
  return process.env[name];
};

const dataByType = {
  telegramApi: {
    accessToken: need('TELEGRAM_BOT_TOKEN'),
    baseUrl: 'https://api.telegram.org',
  },
  googlePalmApi: {
    host: 'https://generativelanguage.googleapis.com',
    apiKey: need('GEMINI_API_KEY'),
  },
  googleApi: {
    email: need('GOOGLE_SA_EMAIL'),
    // allows the key to be pasted with real line breaks or with \n text
    privateKey: need('GOOGLE_SA_PRIVATE_KEY').replace(/\\n/g, '\n'),
    inpersonate: false,
    httpNode: false,
  },
};

const creds = new Map();
for (const node of wf.nodes) {
  for (const [type, ref] of Object.entries(node.credentials || {})) {
    if (!dataByType[type]) throw new Error(`No secret mapping for credential type: ${type}`);
    creds.set(ref.id, { id: ref.id, name: ref.name, type, data: dataByType[type] });
  }
}

fs.writeFileSync('credentials.json', JSON.stringify([...creds.values()]));
console.log(`Prepared ${creds.size} credential(s)`);