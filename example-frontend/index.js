// Order matters. The first import hides a returned OAuth one-time token (`#ott=`, `?handoff=`)
// from Expo Router's copy of the URL, so it must run before anything that records the URL, error
// tracking included. Error tracking comes next so failures in the imports below are reported;
// the exchange then restores the URL for one synchronous step, and the redactor filters those
// parameters from any breadcrumb that step produces. Expo Router starts last.
import "./lib/oauthHandoffUrl";
import "./lib/errorTracking";
import "./lib/oauthHandoff";
import "expo-router/entry";
