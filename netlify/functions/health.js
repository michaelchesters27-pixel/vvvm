exports.handler = async function () {
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok: true,
      version: 'eurusd-v1.0-static-no-build',
      hasTwelveDataKey: Boolean(process.env.TWELVE_DATA_API_KEY || process.env.TWELVE_DATA_KEY || process.env.VITE_TWELVE_DATA_API_KEY),
      hasSupabaseUrl: Boolean(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL),
      hasSupabaseServiceRoleKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY),
      hasSupabaseAnonKey: Boolean(process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY),
      time: new Date().toISOString(),
    }),
  };
};
