// Copy this file to src/firebase-config.js and fill it in from
// Firebase console > Project settings > Your apps > Web app.
// src/firebase-config.js is git-ignored. Never commit a debug token.

export const firebaseConfig = {
  apiKey: '',
  authDomain: '',
  projectId: '',
  storageBucket: '',
  messagingSenderId: '',
  appId: '',
};

// Firebase AI Logic requires App Check. Chrome extension pages can't run
// reCAPTCHA, so StemShift uses the App Check debug provider. Register a
// debug token in Firebase console > App Check > Apps > Manage debug tokens
// and paste it here (or leave it empty and paste it into the Studio's
// Settings panel, where it is kept in chrome.storage.local only).
export const appCheckDebugToken = '';

// Cloud model used for audio transcription and as the hybrid fallback.
export const cloudModel = 'gemini-3.5-flash-lite';
