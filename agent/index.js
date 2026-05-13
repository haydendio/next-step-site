require('dotenv').config();
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const JOBTREAD_API = 'https://api.jobtread.com/pave';
const GRANT_KEY = process.env.JOBTREAD_GRANT_KEY;
const ORG_ID = process.env.JOBTREAD_ORG_ID || '22PLRPxDy3wF';
const MAPS_KEY = process.env.GOOGLE_MAPS_API_KEY;
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL_MS || '300000', 10);
const STATE_FILE = path.join(__dirname, '.agent-state.json');

function validateConfig() {
  if (!GRANT_KEY) throw new Error('JOBTREAD_GRANT_KEY is required in .env');
  if (!MAPS_KEY) throw new Error('GOOGLE_MAPS_API_KEY is required in .env');
}

async function jtQuery(query) {
  const payload = { $: { grantKey: GRANT_KEY }, ...query };
  const { data } = await axios.post(JOBTREAD_API, payload, {
    headers: { 'Content-Type': 'application/json' },
  });
  return data;
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    // First run: look back 60 seconds so we don't reprocess everything
    return { lastChecked: new Date(Date.now() - 60_000).toISOString() };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function streetViewUrl(lat, lng) {
  const params = new URLSearchParams({
    size: '640x480',
    location: `${lat},${lng}`,
    fov: '80',
    pitch: '10',
    key: MAPS_KEY,
  });
  return `https://maps.googleapis.com/maps/api/streetview?${params}`;
}

function satelliteUrl(lat, lng) {
  const params = new URLSearchParams({
    center: `${lat},${lng}`,
    zoom: '19',
    size: '640x480',
    maptype: 'satellite',
    key: MAPS_KEY,
  });
  return `https://maps.googleapis.com/maps/api/staticmap?${params}`;
}

async function uploadUrlToJob(jobId, imageUrl, name) {
  // Tell JobTread to fetch the image from the public URL
  const uploadResult = await jtQuery({
    createUploadRequest: {
      $: { url: imageUrl, organizationId: ORG_ID },
      id: {},
    },
  });

  const uploadRequestId = uploadResult?.createUploadRequest?.id;
  if (!uploadRequestId) {
    throw new Error(`createUploadRequest returned no id for "${name}"`);
  }

  // Attach the uploaded file to the job
  await jtQuery({
    createFile: {
      $: {
        uploadRequestId,
        targetId: jobId,
        targetType: 'job',
        name,
        folder: 'Property Photos',
      },
      id: {},
    },
  });
}

async function processJob(job) {
  const { id, name, number, location } = job;

  if (!location?.latitude || !location?.longitude) {
    console.log(`  [skip] Job #${number} "${name}" — no coordinates found`);
    return;
  }

  const { latitude, longitude, formattedAddress } = location;
  console.log(`  [job] #${number} "${name}" — ${formattedAddress}`);

  await uploadUrlToJob(id, streetViewUrl(latitude, longitude), 'Street View');
  console.log(`    ✓ Street View uploaded`);

  await uploadUrlToJob(id, satelliteUrl(latitude, longitude), 'Satellite View');
  console.log(`    ✓ Satellite View uploaded`);
}

async function poll() {
  const state = loadState();
  const now = new Date().toISOString();
  console.log(`\n[${new Date().toLocaleTimeString()}] Checking for new jobs since ${state.lastChecked}...`);

  const result = await jtQuery({
    organization: {
      $: { id: ORG_ID },
      jobs: {
        $: {
          size: 50,
          where: ['createdAt', '>', state.lastChecked],
          sortBy: [{ field: 'createdAt', order: 'asc' }],
        },
        count: {},
        nodes: {
          id: {},
          name: {},
          number: {},
          createdAt: {},
          location: {
            formattedAddress: {},
            latitude: {},
            longitude: {},
          },
        },
      },
    },
  });

  const jobs = result?.organization?.jobs?.nodes ?? [];

  if (jobs.length === 0) {
    console.log('  No new jobs.');
  } else {
    console.log(`  Found ${jobs.length} new job(s).`);
    for (const job of jobs) {
      try {
        await processJob(job);
      } catch (err) {
        console.error(`  [error] Job #${job.number}: ${err.message}`);
      }
    }
  }

  saveState({ lastChecked: now });
}

async function main() {
  validateConfig();
  console.log('JobTread Photo Agent started');
  console.log(`Organization: ${ORG_ID}`);
  console.log(`Polling every ${POLL_INTERVAL / 1000}s\n`);

  // Run immediately on start, then on interval
  await poll();
  setInterval(poll, POLL_INTERVAL);
}

main().catch((err) => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
