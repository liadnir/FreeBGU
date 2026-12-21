// Settings for a hosted deployment. Leave empty for the demo / Claude artifact.
// To share check-ins between all students, create a free Supabase project, run the SQL in
// docs/architecture.md, enable anonymous sign-ins, and paste the project URL and anon key here.
// The anon key is meant to be public; Row Level Security protects the data.
self.OPENROOMS_CONFIG = {
  // address used in the share message
  SITE_URL: "https://liadnir.github.io/FreeBGU/",
  SUPABASE_URL: "https://cndyeqfgjvsdqmevrwfx.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_n_jK5O4Aa14eqY0wOJntnQ_27YciH0V",
  // Campus opening hours used to cap "free until" (minutes from midnight). Friday closes early.
  DAY_START: 8 * 60,
  DAY_END: 22 * 60,
  FRIDAY_END: 14 * 60,
};
