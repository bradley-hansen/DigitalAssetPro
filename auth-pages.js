// Logic for signin.html and signup.html
import { isConfigured, watchUser, signIn, signUp, resetPassword, friendlyError, signInWithGoogle, finishRedirectSignIn } from "./auth.js";

const form = document.getElementById("auth-form");
const mode = form.dataset.mode; // "signin" | "signup"
const errorBox = document.getElementById("form-error");
const infoBox = document.getElementById("form-info");
const submitBtn = document.getElementById("submit-btn");
const configBanner = document.getElementById("config-banner");

function show(box, msg) {
  box.textContent = msg;
  box.hidden = !msg;
}
function setBusy(busy) {
  submitBtn.disabled = busy;
  submitBtn.dataset.label = submitBtn.dataset.label || submitBtn.textContent;
  submitBtn.textContent = busy ? "Please wait…" : submitBtn.dataset.label;
}

const googleBtn = document.getElementById("google-btn");

if (!isConfigured) {
  configBanner.hidden = false;
  submitBtn.disabled = true;
  if (googleBtn) googleBtn.disabled = true;
}

// Finish a Google sign-in that fell back to redirect.
finishRedirectSignIn()
  .then((user) => { if (user) window.location.replace("dashboard.html"); })
  .catch((err) => show(errorBox, friendlyError(err)));

if (googleBtn) {
  googleBtn.addEventListener("click", async () => {
    show(errorBox, "");
    show(infoBox, "");
    googleBtn.disabled = true;
    try {
      const user = await signInWithGoogle();
      if (user) window.location.replace("dashboard.html");
    } catch (err) {
      show(errorBox, friendlyError(err));
      googleBtn.disabled = false;
    }
  });
}

// Already signed in? Go straight to the dashboard.
watchUser((user) => {
  if (user) window.location.replace("dashboard.html");
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  show(errorBox, "");
  show(infoBox, "");
  const email = form.email.value.trim();
  const password = form.password.value;

  if (mode === "signup") {
    if (password.length < 8) return show(errorBox, "Password must be at least 8 characters.");
    if (password !== form.confirm.value) return show(errorBox, "Passwords don't match.");
  }

  setBusy(true);
  try {
    if (mode === "signup") {
      await signUp(email, password, form.name ? form.name.value.trim() : "");
    } else {
      await signIn(email, password);
    }
    window.location.replace("dashboard.html");
  } catch (err) {
    show(errorBox, friendlyError(err));
    setBusy(false);
  }
});

const forgot = document.getElementById("forgot-link");
if (forgot) {
  forgot.addEventListener("click", async (e) => {
    e.preventDefault();
    show(errorBox, "");
    show(infoBox, "");
    const email = form.email.value.trim();
    if (!email) return show(errorBox, "Enter your email above first, then click “Forgot password?”.");
    try {
      await resetPassword(email);
    } catch (err) {
      // Don't reveal whether an account exists; only surface setup/network problems.
      if (["app/not-configured", "auth/invalid-email", "auth/network-request-failed", "auth/too-many-requests"].includes(err.code)) {
        return show(errorBox, friendlyError(err));
      }
    }
    show(infoBox, "If an account exists for that email, a reset link is on its way.");
  });
}
