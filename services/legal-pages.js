/**
 * Public pages Google Play (and anyone) can open without signing in: the privacy policy, the terms,
 * and how to delete an account. Plain HTML, no scripts. The contact email comes from SUPPORT_EMAIL.
 */
const UPDATED = '11 December 2026';
const APP = 'L5 Fitness';
const OWNER = 'Level5 Fitness';

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function contactLine() {
  const email = (process.env.SUPPORT_EMAIL ?? '').trim();
  return email
    ? `email us at <a href="mailto:${escape(email)}">${escape(email)}</a>`
    : 'contact the Level5 Fitness gym desk';
}

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · ${APP}</title>
<style>
  body { margin: 0; background: #fff; color: #1d1d1f; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 720px; margin: 0 auto; padding: 40px 20px 64px; }
  h1 { font-size: 28px; margin: 0 0 4px; }
  h2 { font-size: 19px; margin: 32px 0 8px; }
  p, li { color: #333; }
  ul { padding-left: 20px; }
  .muted { color: #777; font-size: 14px; }
  a { color: #0a7a3d; }
  nav { margin-top: 40px; font-size: 14px; }
  nav a { margin-right: 16px; }
</style>
</head>
<body><main>
<h1>${escape(title)}</h1>
<p class="muted">${APP} · Last updated ${UPDATED}</p>
${body}
<nav><a href="/privacy">Privacy policy</a><a href="/terms">Terms</a><a href="/delete-account">Delete your account</a></nav>
</main></body>
</html>`;
}

function privacy() {
  return page('Privacy policy', `
<p>${APP} is the members' app of ${OWNER}. This policy explains what we collect, why, who we share it with, and the choices you have. We do not sell your data and we do not show ads.</p>

<h2>What we collect</h2>
<ul>
  <li><b>Account:</b> your name, email address and profile photo, from email sign-up or Google / Apple sign-in.</li>
  <li><b>Body and health profile:</b> sex, date of birth, height, weight and target weight, goal, activity level, diet type, allergies, and any medical notes you choose to add. We also collect your body measurements and weight history.</li>
  <li><b>Daily logs:</b> meals (including meal photos you take or choose), water, workouts, daily check-ins (for example sleep, mood and alcohol), your plan and targets, points and badges.</li>
  <li><b>Steps:</b> if you allow it, we read your daily step count from Health Connect (Android) or Apple Health (iPhone). We only read steps and we never write to these services.</li>
  <li><b>Messages and community:</b> chats with your dietitian, staff and the AI coach; community and group messages; stories, pictures or videos you post; and cheers.</li>
  <li><b>Calls and bookings:</b> class bookings and call appointments. A call is recorded only if you have agreed to recording.</li>
  <li><b>Location you type:</b> your city and state, and whether you go to a gym. We do not use GPS.</li>
  <li><b>Device:</b> a notification token so we can send you reminders, and basic technical logs (time, address of the request and whether it worked) to keep the service secure.</li>
</ul>

<h2>Why we use it</h2>
<ul>
  <li>To run your account and show your progress, plans and targets.</li>
  <li>So your assigned dietitian and the ${OWNER} staff can coach you. You can stop sharing your profile with your dietitian in Settings.</li>
  <li>To write personal suggestions and plans with our AI coach.</li>
  <li>To send reminders and notifications you can switch off.</li>
  <li>To run community features and the leaderboard, only if you have joined them.</li>
  <li>To keep the service safe and fix problems.</li>
</ul>

<h2>Who we share it with</h2>
<p>We share data only with the services that run the app for us, and only for that purpose:</p>
<ul>
  <li><b>Google Firebase:</b> sign-in and push notifications.</li>
  <li><b>OpenAI:</b> the AI coach and meal-photo reading. The messages, photos and profile details needed for a reply are sent to OpenAI to produce it.</li>
  <li><b>Our hosting and storage providers:</b> our servers, database and photo storage.</li>
  <li><b>Google Health Connect / Apple Health:</b> only to read your steps, on your device, when you allow it.</li>
</ul>
<p>Other members see only what you post in a community, and your community name and points if you join the leaderboard. We disclose data to the authorities only when the law requires it.</p>

<h2>Security</h2>
<p>Data is sent over encrypted connections (HTTPS). Access by staff is limited to the members they look after, and access to member data is logged.</p>

<h2>How long we keep it</h2>
<p>We keep your data while your account is open. When you delete your account, we remove your data and files from our systems at once. Copies in backups are removed as those backups expire.</p>

<h2>Your choices and rights</h2>
<ul>
  <li><b>See and download</b> a copy of your data: Settings → Download my data.</li>
  <li><b>Change your consent</b> for health data, wearables, call recording, community and marketing at any time in Settings.</li>
  <li><b>Correct</b> your profile in the app.</li>
  <li><b>Delete your account</b> and all your data: Settings → Delete account, or see <a href="/delete-account">how to delete your account</a>.</li>
</ul>
<p>${APP} is for adults (18 and over). It is not medical advice; talk to a doctor about any medical condition.</p>

<h2>Contact</h2>
<p>For any privacy question or request, ${contactLine()}.</p>
<p>We may update this policy. If the changes are important, we will tell you in the app.</p>
`);
}

function terms() {
  return page('Terms of use', `
<p>By using ${APP}, you agree to these terms.</p>
<h2>The service</h2>
<p>${APP} helps ${OWNER} members track food, water, steps, weight and workouts, follow plans, and talk to their dietitian and coach. Some features are available only to members whom ${OWNER} has enrolled.</p>
<h2>Not medical advice</h2>
<p>Plans, targets and AI suggestions are general fitness and nutrition guidance. They are not a diagnosis or treatment. Check with a doctor before changing your diet or exercise, especially if you are pregnant or have a medical condition. Stop and get help if you feel unwell.</p>
<h2>Your account</h2>
<p>You must be 18 or older. Keep your login private. Give true information so your plan is safe for you.</p>
<h2>Community rules</h2>
<p>Be respectful. Do not post anything abusive, hateful, sexual, illegal, or anything that is not yours to share. We may remove content or disable accounts that break these rules.</p>
<h2>Changes and ending</h2>
<p>We may change or stop features. You can stop using the app and <a href="/delete-account">delete your account</a> at any time.</p>
<h2>Contact</h2>
<p>For any question, ${contactLine()}.</p>
`);
}

function deleteAccount() {
  return page('Delete your L5 Fitness account', `
<p>You can delete your ${APP} account and all of its data at any time.</p>
<h2>In the app</h2>
<ol>
  <li>Open ${APP} and sign in.</li>
  <li>Go to <b>Settings</b>.</li>
  <li>Tap <b>Delete account</b> and confirm.</li>
</ol>
<h2>Without the app</h2>
<p>If you can no longer open the app, ${contactLine()} from the email address on your account and ask us to delete it. We will do so within 7 days.</p>
<h2>What is deleted</h2>
<p>Your profile, body and health data, meals and photos, water, steps, workouts, check-ins, plans, messages, community posts, points, bookings and consents are deleted from our systems right away. Copies in backups are removed as those backups expire. We keep only a record that the account was deleted, so that it cannot sign back in by mistake.</p>
`);
}

const send = (render) => (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.type('html').send(render());
};

module.exports = { privacyPage: send(privacy), termsPage: send(terms), deleteAccountPage: send(deleteAccount) };
