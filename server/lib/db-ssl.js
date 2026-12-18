// pg's ssl option. DB_SSL=off: no TLS (a throwaway local Postgres). Otherwise TLS, and DB_SSL_VERIFY=on also checks the server certificate.
// shortcut: verification stays opt-in until a read-only connect to the real database confirms its chain verifies; then make it the default.
export const dbSslOption = (env = process.env) => (env.DB_SSL === 'off' ? false : { rejectUnauthorized: env.DB_SSL_VERIFY === 'on' });
