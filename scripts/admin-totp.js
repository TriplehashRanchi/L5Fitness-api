/**
 * Makes the secret for the admin's two-step sign-in. Scan the address below in an authenticator app
 * (Google Authenticator, Authy, 1Password), then add the secret to the API's environment:
 *
 *   ADMIN_TOTP_SECRET=<the secret>
 *
 * and restart. From then on the admin signs in with the password AND the 6-digit code.
 * Run with: npm run admin:totp
 */
const totp = require('../services/totp');

const secret = totp.newSecret();
const account = encodeURIComponent(process.env.ADMIN_EMAIL || 'admin');
console.log(`ADMIN_TOTP_SECRET=${secret}\n`);
console.log('Add this address to an authenticator app (or type the secret in by hand):');
console.log(`otpauth://totp/L5%20Fitness:${account}?secret=${secret}&issuer=L5%20Fitness&digits=6&period=30`);
