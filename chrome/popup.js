// Configuration - Production Setup
const CONFIG = {
  salesforceLoginUrl: "https://login.salesforce.com",
  clientId:
    "3MVG9p1Q1BCe9GmCK.2GT3FP11uBOviHb5qJPJvlkCtUE52LJ_ODY9s2ea_B5E3Fw3xVeiYH3bxLOESNXIMHF",
  defaults: {
    agency: "A157",
    position: "Agent",
    status: "Lead",
    nextStep: "F/up to schedule AI",
    recordTypeId: "0125f000000a5IlAAI"
  }
};

const DEBUG = true;

function debugLog(message, ...args) {
  if (DEBUG) {
    console.log(message, ...args);
  }
}

// Log extension ID at startup so we can verify it matches Connected App callback URLs
console.log("[Popup] Extension ID:", chrome.runtime.id);
console.log(
  "[Popup] Expected redirect URI:",
  `https://${chrome.runtime.id}.chromiumapp.org/oauth2`
);

// State
let accessToken = null;
let instanceUrl = null;
let currentUserId = null;
let currentUserName = "";

// PKCE state
let codeVerifier = null;

// Pending follow-up state (set after successful candidate creation)
let pendingFollowUp = null;

// ============================================
// PKCE Helper Functions
// ============================================

// Generate a random string for code verifier
function generateRandomString(length) {
  const charset =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._";
  let result = "";
  const randomValues = new Uint8Array(length);
  crypto.getRandomValues(randomValues);
  for (let i = 0; i < length; i++) {
    result += charset[randomValues[i] % charset.length];
  }
  return result;
}

// Generate SHA-256 hash and convert to base64url
async function generateCodeChallenge(verifier) {
  const encoder = new TextEncoder();
  const data = encoder.encode(verifier);
  const hash = await crypto.subtle.digest("SHA-256", data);

  // Convert hash to base64url
  const base64 = btoa(String.fromCharCode(...new Uint8Array(hash)));
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

// DOM Elements
let loginSection, mainSection, notLinkedInSection;
let loginBtn, createBtn, logoutBtn;
let statusBar, statusIcon, statusText;
let profileAvatar, profileName, profileHeadline;
let firstNameInput,
  lastNameInput,
  linkedinUrlInput,
  emailInput,
  phoneInput,
  birthdayInput;
let agencySelect, positionSelect, statusSelect, nextStepSelect;
let saveAnywayBtn;
let testAsSection, testAsRecruiterSelect;
let salesManagerGroup, salesManagerSelect;
let pendingDuplicateData = null;

const ADMIN_USERS = ["Pat Baker"];
let scheduleFollowUpCheckbox, followUpModal, followUpDateInput;
let createNoteCheckbox;
let modalConfirmBtn, modalCancelBtn, modalStatus, modalCandidateName;
let scheduleInterviewCheckbox,
  interviewModal,
  interviewDateInput,
  interviewTimeInput;
let interviewTypeSelect, interviewConfirmBtn, interviewCancelBtn;
let interviewModalStatus, interviewCandidateName;

// Initialize
document.addEventListener("DOMContentLoaded", async () => {
  initializeElements();
  await checkAuth();
  await checkCurrentTab();
});

// Re-check auth when popup becomes visible (fixes "Waiting..." persistence)
document.addEventListener("visibilitychange", async () => {
  if (!document.hidden) {
    debugLog("[Popup] Popup became visible, re-checking auth...");
    await checkAuth();
  }
});

function initializeElements() {
  debugLog("[Popup] Initializing elements...");

  loginSection = document.getElementById("loginSection");
  mainSection = document.getElementById("mainSection");
  notLinkedInSection = document.getElementById("notLinkedInSection");

  loginBtn = document.getElementById("loginBtn");
  createBtn = document.getElementById("createBtn");
  logoutBtn = document.getElementById("logoutBtn");
  saveAnywayBtn = document.getElementById("saveAnywayBtn");
  testAsSection = document.getElementById("testAsSection");
  testAsRecruiterSelect = document.getElementById("testAsRecruiter");
  salesManagerGroup = document.getElementById("salesManagerGroup");
  salesManagerSelect = document.getElementById("salesManagerSelect");

  debugLog("[Popup] createBtn found:", createBtn);

  statusBar = document.getElementById("statusBar");
  statusIcon = statusBar.querySelector(".status-icon");
  statusText = statusBar.querySelector(".status-text");

  profileAvatar = document.getElementById("profileAvatar");
  profileName = document.getElementById("profileName");
  profileHeadline = document.getElementById("profileHeadline");

  firstNameInput = document.getElementById("firstName");
  lastNameInput = document.getElementById("lastName");
  linkedinUrlInput = document.getElementById("linkedinUrl");
  emailInput = document.getElementById("email");
  phoneInput = document.getElementById("phone");
  birthdayInput = document.getElementById("birthday");

  agencySelect = document.getElementById("agency");
  positionSelect = document.getElementById("position");
  statusSelect = document.getElementById("status");
  nextStepSelect = document.getElementById("nextStep");

  createNoteCheckbox = document.getElementById("createNoteCheckbox");

  // Event listeners
  if (loginBtn) {
    debugLog("[Popup] Adding click listener to loginBtn");
    loginBtn.addEventListener("click", function (e) {
      debugLog("[Popup] Login button clicked!");
      e.preventDefault();
      handleLogin();
    });
  } else {
    debugLog("[Popup] WARNING: loginBtn not found!");
  }

  if (createBtn) {
    debugLog("[Popup] Adding click listener to createBtn");
    createBtn.addEventListener("click", function (e) {
      debugLog("[Popup] Create button clicked!");
      e.preventDefault();
      handleCreateCandidate();
    });
  }
  if (logoutBtn) logoutBtn.addEventListener("click", handleLogout);
  if (saveAnywayBtn) saveAnywayBtn.addEventListener("click", handleSaveAnyway);
  if (testAsRecruiterSelect) {
    testAsRecruiterSelect.addEventListener("change", updateSalesManagerVisibility);
  }

  // Follow-up modal elements
  scheduleFollowUpCheckbox = document.getElementById("scheduleFollowUp");
  followUpModal = document.getElementById("followUpModal");
  followUpDateInput = document.getElementById("followUpDate");
  modalConfirmBtn = document.getElementById("modalConfirmBtn");
  modalCancelBtn = document.getElementById("modalCancelBtn");
  modalStatus = document.getElementById("modalStatus");
  modalCandidateName = document.getElementById("modalCandidateName");

  if (modalConfirmBtn) {
    modalConfirmBtn.addEventListener("click", handleFollowUpConfirm);
  }
  if (modalCancelBtn) {
    modalCancelBtn.addEventListener("click", handleFollowUpCancel);
  }

  // AI Interview modal elements
  scheduleInterviewCheckbox = document.getElementById("scheduleInterview");
  interviewModal = document.getElementById("interviewModal");
  interviewDateInput = document.getElementById("interviewDate");
  interviewTimeInput = document.getElementById("interviewTime");
  interviewTypeSelect = document.getElementById("interviewType");
  interviewConfirmBtn = document.getElementById("interviewConfirmBtn");
  interviewCancelBtn = document.getElementById("interviewCancelBtn");
  interviewModalStatus = document.getElementById("interviewModalStatus");
  interviewCandidateName = document.getElementById("interviewCandidateName");

  if (interviewConfirmBtn) {
    interviewConfirmBtn.addEventListener("click", handleInterviewConfirm);
  }
  if (interviewCancelBtn) {
    interviewCancelBtn.addEventListener("click", handleInterviewCancel);
  }

  // Feedback event listeners
  const feedbackToggle = document.getElementById("feedbackToggle");
  if (feedbackToggle) {
    feedbackToggle.addEventListener("click", toggleFeedback);
  }

  const fbTypeButtons = document.querySelectorAll(".fb-type-btn");
  fbTypeButtons.forEach((btn) => {
    btn.addEventListener("click", function () {
      selectFbType(this);
    });
  });

  const submitFbBtn = document.getElementById("submitFbBtn");
  if (submitFbBtn) {
    submitFbBtn.addEventListener("click", submitFeedback);
  }

  debugLog("[Popup] Elements initialized");
}

async function checkAuth() {
  const stored = await chrome.storage.local.get([
    "accessToken",
    "instanceUrl",
    "userId",
    "oauthInProgress",
    "oauthTimestamp",
    "lastOAuthError"
  ]);

  // Display any stored OAuth error from background service worker
  if (stored.lastOAuthError) {
    debugLog("[Popup] Found stored OAuth error:", stored.lastOAuthError);
    showStatus("OAuth error: " + stored.lastOAuthError, "error");
    await chrome.storage.local.remove(["lastOAuthError"]);
  }

  // If OAuth is in progress, check if it's stale (>60 seconds)
  if (stored.oauthInProgress) {
    const elapsed = Date.now() - (stored.oauthTimestamp || 0);
    const oneMinute = 60 * 1000;

    if (elapsed > oneMinute) {
      debugLog("[Popup] OAuth state is stale (>60s), clearing...");
      await chrome.storage.local.remove([
        "oauthInProgress",
        "codeVerifier",
        "oauthState",
        "oauthTimestamp"
      ]);
      // Continue to show login button
    } else {
      debugLog("[Popup] OAuth in progress, showing waiting state");
      showLoginSection();
      showStatus(
        "Completing authentication in other tab... Click button to cancel.",
        "info"
      );
      loginBtn.disabled = false;
      loginBtn.innerHTML = "Cancel &amp; Retry";

      // Allow user to cancel the stale OAuth and retry
      loginBtn.onclick = async function () {
        debugLog("[Popup] User cancelled stale OAuth");
        await chrome.storage.local.remove([
          "oauthInProgress",
          "codeVerifier",
          "oauthState",
          "oauthTimestamp"
        ]);
        loginBtn.onclick = null;
        loginBtn.innerHTML = "Connect to Salesforce";
        loginBtn.addEventListener("click", function (e) {
          e.preventDefault();
          handleLogin();
        });
        showStatus("Ready to connect.", "info");
      };

      // Listen for OAuth completion
      chrome.storage.onChanged.addListener(
        function oauthCompleteListener(changes, area) {
          if (
            area === "local" &&
            changes.accessToken &&
            changes.accessToken.newValue
          ) {
            debugLog("[Popup] OAuth completed, credentials received!");
            chrome.storage.onChanged.removeListener(oauthCompleteListener);
            // Reload auth state
            checkAuth();
          }
        }
      );
      return;
    }
  }

  if (stored.accessToken && stored.instanceUrl) {
    accessToken = stored.accessToken;
    instanceUrl = stored.instanceUrl;
    currentUserId = stored.userId;

    // Verify token is still valid and fetch user's agency
    try {
      const response = await fetch(
        `${instanceUrl}/services/data/v59.0/sobjects/User/${currentUserId}?fields=Id,Name,Agency__c`,
        {
          headers: { Authorization: `Bearer ${accessToken}` }
        }
      );

      if (response.ok) {
        const userData = await response.json();

        // Set the user's agency in the dropdown if available
        if (userData.Agency__c) {
          await setUserAgency(userData.Agency__c);
        }

        // Show admin test mode panel for authorized admin users only
        if (
          userData.Name &&
          ADMIN_USERS.some((admin) =>
            userData.Name.toLowerCase().includes(admin.toLowerCase())
          )
        ) {
          if (testAsSection) testAsSection.classList.remove("hidden");
        }

        currentUserName = userData.Name || "";
        showMainSection();
        updateSalesManagerVisibility();
        loadDynamicOptions();
        return;
      }

      // Token expired - attempt refresh via background
      if (response.status === 401) {
        const refreshResult = await chrome.runtime.sendMessage({
          action: "refreshAuth"
        });
        if (refreshResult && refreshResult.success) {
          // Re-read the updated credentials
          const updated = await chrome.storage.local.get([
            "accessToken",
            "instanceUrl",
            "userId",
            "userName"
          ]);
          accessToken = updated.accessToken;
          instanceUrl = updated.instanceUrl;
          currentUserId = updated.userId;
          currentUserName = updated.userName || "";
          showMainSection();
          updateSalesManagerVisibility();
          loadDynamicOptions();
          return;
        }
      }
    } catch (e) {
      debugLog("Token verification failed");
    }

    // Token invalid and refresh failed, clear and show login
    await chrome.storage.local.remove([
      "accessToken",
      "instanceUrl",
      "userId",
      "refreshToken"
    ]);
    accessToken = null;
    instanceUrl = null;
  }

  showLoginSection();
}

async function checkCurrentTab() {
  let tab = null;

  // First, check if we have captured profile data from the button click
  const stored = await chrome.storage.local.get([
    "sourceTabId",
    "sourceTabUrl",
    "capturedProfileData"
  ]);
  debugLog("Stored data:", stored);

  // If we have captured profile data, use it directly!
  if (stored.capturedProfileData) {
    debugLog("Using captured profile data:", stored.capturedProfileData);
    updateProfilePreview(stored.capturedProfileData);
    // Clear the stored data
    chrome.storage.local.remove([
      "sourceTabId",
      "sourceTabUrl",
      "capturedProfileData"
    ]);
    return;
  }

  // Otherwise, try to get data from the tab
  if (stored.sourceTabId) {
    try {
      tab = await chrome.tabs.get(stored.sourceTabId);
      debugLog("Using source tab:", tab.url);
      chrome.storage.local.remove([
        "sourceTabId",
        "sourceTabUrl",
        "capturedProfileData"
      ]);
    } catch (e) {
      debugLog("Source tab no longer exists:", e);
    }
  }

  // Fallback: try current active tab (when clicking extension icon directly)
  if (!tab) {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs[0];

    // If current tab isn't LinkedIn, search for a LinkedIn tab
    if (!tab || !tab.url || !tab.url.includes("linkedin.com/in/")) {
      const linkedinTabs = await chrome.tabs.query({
        url: "*://*.linkedin.com/in/*"
      });
      if (linkedinTabs.length > 0) {
        tab = linkedinTabs[0];
        debugLog("Found LinkedIn tab:", tab.url);
      }
    }
  }

  if (!tab) {
    showStatus("Please navigate to a LinkedIn profile page", "error");
    return;
  }

  debugLog("Current tab URL:", tab.url);

  if (tab.url && tab.url.includes("linkedin.com/in/")) {
    // On a LinkedIn profile page
    try {
      // First, try to inject the content script if it's not already there
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content.js"]
        });
        debugLog("Content script injected");
      } catch (injectError) {
        debugLog(
          "Content script already loaded or injection failed:",
          injectError
        );
      }

      // Wait a moment for the script to initialize
      await new Promise((resolve) => setTimeout(resolve, 500));

      const response = await chrome.tabs.sendMessage(tab.id, {
        action: "getProfileData"
      });
      debugLog("Profile data response:", response);

      if (response && (response.firstName || response.profileUrl)) {
        updateProfilePreview(response);
        // Also update the linkedin URL even if name wasn't found
        if (!response.firstName && response.profileUrl) {
          linkedinUrlInput.value = response.profileUrl;
          showStatus(
            "Profile URL captured. Please enter name manually.",
            "info"
          );
        }
      } else {
        // Try to at least get the URL from the tab
        linkedinUrlInput.value = tab.url.split("?")[0];
        showStatus(
          "Could not auto-detect profile. Please enter name manually.",
          "info"
        );
      }
    } catch (e) {
      debugLog("Could not get profile data:", e);
      // At least set the LinkedIn URL from the tab
      linkedinUrlInput.value = tab.url.split("?")[0];
      showStatus("Please enter candidate information manually.", "info");
    }
  } else {
    // Not on LinkedIn profile
    if (!accessToken) {
      showLoginSection();
    } else {
      showNotLinkedInSection();
    }
  }
}

function showLoginSection() {
  loginSection.classList.remove("hidden");
  mainSection.classList.add("hidden");
  notLinkedInSection.classList.add("hidden");
}

function showMainSection() {
  loginSection.classList.add("hidden");
  mainSection.classList.remove("hidden");
  notLinkedInSection.classList.add("hidden");
}

function showNotLinkedInSection() {
  loginSection.classList.add("hidden");
  mainSection.classList.add("hidden");
  notLinkedInSection.classList.remove("hidden");
}

// Set the agency dropdown based on logged-in user's agency
async function setUserAgency(userAgency) {
  if (!userAgency) {
    debugLog("[Agency] No agency found for user, using default");
    return;
  }

  debugLog("[Agency] Setting agency dropdown to:", userAgency);

  // Check if the user's agency exists in the dropdown options
  const agencyOption = Array.from(agencySelect.options).find(
    (option) => option.value === userAgency
  );

  if (agencyOption) {
    agencySelect.value = userAgency;
    debugLog("[Agency] Successfully set agency to:", userAgency);

    // Store the user's agency for future use
    await chrome.storage.local.set({ userAgency: userAgency });
  } else {
    debugLog(
      "[Agency] Warning: User's agency",
      userAgency,
      "not found in dropdown options"
    );
    // Optionally, you could add the agency to the dropdown dynamically:
    // const newOption = document.createElement('option');
    // newOption.value = userAgency;
    // newOption.textContent = userAgency;
    // agencySelect.appendChild(newOption);
    // agencySelect.value = userAgency;
  }
}

// Returns true when Amy Johnston is the effective recruiter (logged in or test mode)
function isAmyEffectiveRecruiter() {
  const testValue = testAsRecruiterSelect?.value || "";
  const effectiveName = testValue || currentUserName || "";
  return effectiveName.toLowerCase().includes("amy johnston");
}

// Show/hide the Sales Manager picklist based on effective recruiter
function updateSalesManagerVisibility() {
  if (!salesManagerGroup) return;
  if (isAmyEffectiveRecruiter()) {
    salesManagerGroup.classList.remove("hidden");
  } else {
    salesManagerGroup.classList.add("hidden");
    if (salesManagerSelect) salesManagerSelect.value = "";
  }
}

// Fetch recruiter users from Salesforce and populate the test-mode dropdown,
// then fetch sales manager picklist values and populate the SM select.
async function loadDynamicOptions() {
  try {
    const recruiterResult = await chrome.runtime.sendMessage({
      action: "getActiveUsers"
    });

    if (recruiterResult?.success && recruiterResult.values?.length > 0 && testAsRecruiterSelect) {
      testAsRecruiterSelect.innerHTML = '<option value="">— Use My Own Login —</option>';
      recruiterResult.values.forEach(({ label, value }) => {
        const opt = document.createElement("option");
        opt.value = value;
        opt.textContent = label;
        testAsRecruiterSelect.appendChild(opt);
      });
    }

    const smResult = await chrome.runtime.sendMessage({
      action: "getFieldPicklistValues",
      objectName: "Candidate__c",
      fieldName: "Sales_Manager__c"
    });

    if (smResult?.success && smResult.values?.length > 0 && salesManagerSelect) {
      salesManagerSelect.innerHTML = '<option value="">— Select Sales Manager —</option>';
      smResult.values.forEach(({ label, value }) => {
        const opt = document.createElement("option");
        opt.value = value;
        opt.textContent = label;
        salesManagerSelect.appendChild(opt);
      });
    }
  } catch (e) {
    debugLog("[Popup] Failed to load dynamic options:", e);
  }

  // Re-evaluate visibility after dynamic options are loaded, since replacing
  // the recruiter select's innerHTML can reset its value in some browsers.
  updateSalesManagerVisibility();
}

function updateProfilePreview(data) {
  if (data.firstName && data.lastName) {
    const initials = (data.firstName[0] || "") + (data.lastName[0] || "");
    profileAvatar.textContent = initials.toUpperCase();
    profileName.textContent = `${data.firstName} ${data.lastName}`;
    profileHeadline.textContent = data.headline || "LinkedIn Profile";

    firstNameInput.value = data.firstName;
    lastNameInput.value = data.lastName;
    linkedinUrlInput.value = data.profileUrl || "";

    // Populate email, phone, and birthday if available
    if (data.email) {
      emailInput.value = data.email;
    }
    if (data.phone) {
      phoneInput.value = data.phone;
    }
    if (data.birthday) {
      birthdayInput.value = data.birthday;
    }
  }
}

function showStatus(message, type = "info") {
  statusBar.classList.remove("hidden", "error", "success");
  if (type === "error" || type === "warning") {
    statusBar.classList.add("error");
    statusIcon.textContent = type === "warning" ? "⚠️" : "❌";
  } else if (type === "success") {
    statusBar.classList.add("success");
    statusIcon.textContent = "✅";
  } else {
    statusIcon.textContent = "ℹ️";
  }
  statusText.textContent = message;

  // Hide the Save Anyway button whenever a new status is shown (unless it's a duplicate warning)
  if (type !== "warning" && saveAnywayBtn) {
    saveAnywayBtn.classList.add("hidden");
    pendingDuplicateData = null;
  }
}

async function handleLogin() {
  debugLog("[Login] Starting login process...");

  loginBtn.disabled = true;
  loginBtn.innerHTML =
    '<span class="loading"><span class="spinner"></span> Connecting...</span>';

  try {
    console.log("[Login] Delegating OAuth to background service worker...");

    // Delegate the entire OAuth flow to the background service worker.
    // The service worker persists even if this popup closes when the
    // auth window opens, so the flow completes reliably.
    const result = await chrome.runtime.sendMessage({ action: "startOAuth" });

    if (result && result.success) {
      showStatus("Authentication complete!", "success");
      await checkAuth();
    } else {
      const errMsg = result?.error || "Authentication failed";
      throw new Error(errMsg);
    }
  } catch (error) {
    console.error("[Login] Error:", error);
    // If the popup closed and reopened, the message channel breaks.
    // Check if auth actually completed while popup was closed.
    const stored = await chrome.storage.local.get(["accessToken"]);
    if (stored.accessToken) {
      showStatus("Authentication complete!", "success");
      await checkAuth();
    } else {
      showStatus("Authentication failed: " + error.message, "error");
    }
  } finally {
    loginBtn.disabled = false;
    loginBtn.innerHTML = "Connect to Salesforce";
  }
}

async function handleLogout() {
  await chrome.storage.local.remove([
    "accessToken",
    "instanceUrl",
    "userId",
    "refreshToken",
    "oauthInProgress",
    "codeVerifier",
    "oauthTimestamp"
  ]);
  accessToken = null;
  instanceUrl = null;
  currentUserId = null;
  showLoginSection();
}

async function handleCreateCandidate() {
  const firstName = firstNameInput.value.trim();
  const lastName = lastNameInput.value.trim();
  const linkedinUrl = linkedinUrlInput.value.trim();
  const email = emailInput.value.trim();
  const phone = phoneInput.value.trim();
  const birthday = birthdayInput.value.trim();

  // DO NOT log PII (email, phone, birthday)
  debugLog("[Popup] Form values captured (PII redacted)");

  if (!firstName || !lastName) {
    showStatus("Please enter first and last name", "error");
    return;
  }

  if (isAmyEffectiveRecruiter() && !salesManagerSelect?.value) {
    showStatus("Please select a Sales Manager", "error");
    return;
  }

  createBtn.disabled = true;
  createBtn.innerHTML =
    '<span class="loading"><span class="spinner"></span> Creating...</span>';

  try {
    // Check if we have stored auth - the popup window may need to read from storage
    const stored = await chrome.storage.local.get([
      "accessToken",
      "instanceUrl"
    ]);
    if (!stored.accessToken) {
      throw new Error(
        "Not authenticated. Please click the extension icon to connect to Salesforce first."
      );
    }

    debugLog("Creating candidate via background script...");
    // DO NOT log PII

    // Route through background script to avoid CORS issues
    const response = await chrome.runtime.sendMessage({
      action: "createCandidateWithContact",
      data: {
        firstName,
        lastName,
        email,
        phone,
        birthday,
        linkedinUrl,
        agency: agencySelect.value,
        position: positionSelect.value,
        status: statusSelect.value,
        nextStep: nextStepSelect.value,
        overrideRecruiterName:
          testAsRecruiterSelect && testAsRecruiterSelect.value
            ? testAsRecruiterSelect.value
            : null,
        overrideSalesManager:
          isAmyEffectiveRecruiter() && salesManagerSelect?.value
            ? salesManagerSelect.value
            : null
      }
    });

    debugLog("Background response:", response);

    if (response && response.isDuplicate) {
      pendingDuplicateData = {
        firstName,
        lastName,
        email,
        phone,
        birthday,
        linkedinUrl,
        agency: agencySelect.value,
        position: positionSelect.value,
        status: statusSelect.value,
        nextStep: nextStepSelect.value,
        overrideRecruiterName:
          testAsRecruiterSelect && testAsRecruiterSelect.value
            ? testAsRecruiterSelect.value
            : null,
        overrideSalesManager:
          isAmyEffectiveRecruiter() && salesManagerSelect?.value
            ? salesManagerSelect.value
            : null
      };
      showStatus("Possible duplicate detected. Not this person?", "warning");
      if (saveAnywayBtn) saveAnywayBtn.classList.remove("hidden");
      return;
    }

    if (response && response.success) {
      showStatus("Candidate & Contact created!", "success");

      // Store creation result for post-creation actions
      pendingFollowUp = {
        candidateId: response.candidateId,
        contactId: response.contactId,
        candidateName: `${firstName} ${lastName}`,
        recordUrl: response.recordUrl,
        needsFollowUp: !!(
          scheduleFollowUpCheckbox && scheduleFollowUpCheckbox.checked
        ),
        needsInterview: !!(
          scheduleInterviewCheckbox && scheduleInterviewCheckbox.checked
        ),
        needsNote: !!(createNoteCheckbox && createNoteCheckbox.checked)
      };

      showNextPostCreationAction();
    } else {
      throw new Error(response?.error || "Unknown error occurred");
    }
  } catch (error) {
    debugLog("Create error:", error);

    // Check for common errors and provide user-friendly messages
    const errorMsg = error.message || "";

    if (
      errorMsg.includes("duplicate value found") ||
      errorMsg.includes("DUPLICATE")
    ) {
      showStatus(
        "⚠️ This person already exists in Salesforce (duplicate email found).",
        "error"
      );
    } else if (
      errorMsg.includes("Session expired") ||
      errorMsg.includes("invalid") ||
      errorMsg.includes("INVALID_SESSION")
    ) {
      // Clear stored credentials
      await chrome.storage.local.remove([
        "accessToken",
        "instanceUrl",
        "userId"
      ]);
      showStatus(
        'Session expired. Please click "Disconnect" then reconnect to Salesforce.',
        "error"
      );
    } else if (errorMsg.includes("REQUIRED_FIELD_MISSING")) {
      showStatus(
        "⚠️ Missing required field. Please fill in all required information.",
        "error"
      );
    } else if (errorMsg.includes("No such column")) {
      showStatus(
        "⚠️ Field configuration error. Please contact your administrator.",
        "error"
      );
    } else {
      showStatus("Failed: " + errorMsg, "error");
    }
  } finally {
    createBtn.disabled = false;
    createBtn.innerHTML = "✨ Create Candidate in Salesforce";
  }
}

async function handleSaveAnyway() {
  if (!pendingDuplicateData) return;

  const data = pendingDuplicateData;
  pendingDuplicateData = null;

  if (saveAnywayBtn) saveAnywayBtn.classList.add("hidden");

  createBtn.disabled = true;
  createBtn.innerHTML =
    '<span class="loading"><span class="spinner"></span> Saving...</span>';

  try {
    const response = await chrome.runtime.sendMessage({
      action: "createCandidateWithContactForce",
      data
    });

    if (response && response.success) {
      showStatus("Candidate & Contact created!", "success");
      pendingFollowUp = {
        candidateId: response.candidateId,
        contactId: response.contactId,
        candidateName: `${data.firstName} ${data.lastName}`,
        recordUrl: response.recordUrl,
        needsFollowUp: !!(
          scheduleFollowUpCheckbox && scheduleFollowUpCheckbox.checked
        ),
        needsInterview: !!(
          scheduleInterviewCheckbox && scheduleInterviewCheckbox.checked
        ),
        needsNote: !!(createNoteCheckbox && createNoteCheckbox.checked)
      };
      showNextPostCreationAction();
    } else {
      showStatus("Failed: " + (response?.error || "Unknown error"), "error");
    }
  } catch (err) {
    showStatus("Failed: " + (err.message || "Unknown error"), "error");
  } finally {
    createBtn.disabled = false;
    createBtn.innerHTML = "✨ Create Candidate in Salesforce";
  }
}

// ============================================
// FOLLOW-UP CALL MODAL HANDLERS
// ============================================

// Determines which post-creation modal to show next, or opens SF record
function showNextPostCreationAction() {
  if (!pendingFollowUp) return;

  // Priority 1: Follow-up modal
  if (pendingFollowUp.needsFollowUp) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    followUpDateInput.value = tomorrow.toISOString().split("T")[0];
    modalCandidateName.textContent = pendingFollowUp.candidateName;
    followUpModal.classList.remove("hidden");
    return;
  }

  // Priority 2: Interview modal
  if (pendingFollowUp.needsInterview) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    interviewDateInput.value = tomorrow.toISOString().split("T")[0];
    interviewCandidateName.textContent = pendingFollowUp.candidateName;
    interviewTypeSelect.value = "Ci-First";
    interviewModal.classList.remove("hidden");
    return;
  }

  // Priority 3: Note modal in Salesforce (NEW - LAST)
  if (pendingFollowUp.needsNote) {
    openSalesforceTabWithNote();
    return;
  }

  // Priority 4: Just open record
  if (pendingFollowUp.recordUrl) {
    chrome.tabs.create({ url: pendingFollowUp.recordUrl });
  }
  pendingFollowUp = null;
}

async function handleFollowUpConfirm() {
  const followUpDate = followUpDateInput.value;

  if (!followUpDate) {
    showModalStatus("Please select a date", "error");
    return;
  }

  if (!pendingFollowUp) {
    showModalStatus("No candidate data available", "error");
    return;
  }

  modalConfirmBtn.disabled = true;
  modalConfirmBtn.innerHTML =
    '<span class="loading"><span class="spinner"></span> Creating...</span>';

  try {
    const response = await chrome.runtime.sendMessage({
      action: "createFollowUpTask",
      data: {
        candidateId: pendingFollowUp.candidateId,
        contactId: pendingFollowUp.contactId,
        candidateName: pendingFollowUp.candidateName,
        activityDate: followUpDate
      }
    });

    if (response && response.success) {
      showModalStatus("Follow-up call scheduled!", "success");
      setTimeout(() => {
        closeFollowUpModal();
        pendingFollowUp.needsFollowUp = false;
        showNextPostCreationAction();
      }, 1000);
    } else {
      throw new Error(response?.error || "Failed to create task");
    }
  } catch (error) {
    debugLog("Follow-up task creation error:", error);
    const errDetail = error.message || "Unknown error";
    showModalStatus("Could not schedule call: " + errDetail, "warning");
    setTimeout(() => {
      closeFollowUpModal();
      pendingFollowUp.needsFollowUp = false;
      showNextPostCreationAction();
    }, 4000);
  } finally {
    modalConfirmBtn.disabled = false;
    modalConfirmBtn.innerHTML = "Confirm";
  }
}

function handleFollowUpCancel() {
  closeFollowUpModal();
  pendingFollowUp.needsFollowUp = false;
  showNextPostCreationAction();
}

function closeFollowUpModal() {
  followUpModal.classList.add("hidden");
  modalStatus.classList.add("hidden");
}

function showModalStatus(message, type) {
  modalStatus.textContent = message;
  modalStatus.className = "modal-status " + type;
  modalStatus.classList.remove("hidden");
}

// ============================================
// AI INTERVIEW MODAL HANDLERS
// ============================================

async function handleInterviewConfirm() {
  const interviewDate = interviewDateInput.value;
  const interviewTime = interviewTimeInput.value;

  if (!interviewDate) {
    showInterviewModalStatus("Please select a date", "error");
    return;
  }

  if (!interviewTime) {
    showInterviewModalStatus("Please select a time", "error");
    return;
  }

  if (!pendingFollowUp) {
    showInterviewModalStatus("No candidate data available", "error");
    return;
  }

  interviewConfirmBtn.disabled = true;
  interviewConfirmBtn.innerHTML =
    '<span class="loading"><span class="spinner"></span> Creating...</span>';

  try {
    // Combine date and time into ISO DateTime string
    const dateTimeISO = `${interviewDate}T${interviewTime}:00.000Z`;

    const response = await chrome.runtime.sendMessage({
      action: "createInterview",
      data: {
        candidateId: pendingFollowUp.candidateId,
        candidateName: pendingFollowUp.candidateName,
        interviewType: interviewTypeSelect.value,
        dateTimeScheduled: dateTimeISO
      }
    });

    if (response && response.success) {
      showInterviewModalStatus("AI Interview scheduled!", "success");
      setTimeout(() => {
        closeInterviewModal();
        pendingFollowUp.needsInterview = false;
        showNextPostCreationAction();
      }, 1000);
    } else {
      throw new Error(response?.error || "Failed to create interview");
    }
  } catch (error) {
    debugLog("Interview creation error:", error);
    const errDetail = error.message || "Unknown error";
    showInterviewModalStatus(
      "Could not schedule interview: " + errDetail,
      "warning"
    );
    setTimeout(() => {
      closeInterviewModal();
      pendingFollowUp.needsInterview = false;
      showNextPostCreationAction();
    }, 4000);
  } finally {
    interviewConfirmBtn.disabled = false;
    interviewConfirmBtn.innerHTML = "Confirm";
  }
}

function handleInterviewCancel() {
  closeInterviewModal();
  pendingFollowUp.needsInterview = false;
  showNextPostCreationAction();
}

function closeInterviewModal() {
  interviewModal.classList.add("hidden");
  interviewModalStatus.classList.add("hidden");
}

function showInterviewModalStatus(message, type) {
  interviewModalStatus.textContent = message;
  interviewModalStatus.className = "modal-status " + type;
  interviewModalStatus.classList.remove("hidden");
}

// ============================================
// NOTE CREATION (SALESFORCE UI)
// ============================================

async function openSalesforceTabWithNote() {
  try {
    showStatus("Opening Salesforce...", "info");

    // Open Salesforce candidate record in new tab
    const tab = await chrome.tabs.create({
      url: pendingFollowUp.recordUrl,
      active: true
    });

    debugLog("[Popup] Opened SF tab:", tab.id);

    // Wait for tab to load
    await waitForTabLoad(tab.id);

    showStatus("Opening note modal...", "info");

    // Send note request to background
    const result = await chrome.runtime.sendMessage({
      action: "OPEN_NOTE_IN_SF",
      tabId: tab.id,
      recordId: pendingFollowUp.candidateId
    });

    debugLog("[Popup] Note modal result:", result);

    if (result && result.success) {
      showStatus("Note saved in Salesforce!", "success");
    } else {
      showStatus("Note creation cancelled or timed out", "warning");
    }

    // Clear note flag
    pendingFollowUp.needsNote = false;
    pendingFollowUp = null;
  } catch (error) {
    debugLog("[Popup] Error opening SF tab with note:", error);
    showStatus("Could not create note: " + error.message, "error");

    // Continue anyway - don't block the user
    pendingFollowUp.needsNote = false;
    pendingFollowUp = null;
  }
}

function waitForTabLoad(tabId) {
  return new Promise((resolve) => {
    debugLog("[Popup] Waiting for tab to load:", tabId);

    // Listen for tab update
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        chrome.tabs.onUpdated.removeListener(listener);
        debugLog("[Popup] Tab loaded, waiting for LWC initialization...");
        // Extra wait for LWC components to initialize
        setTimeout(resolve, 2000);
      }
    };

    chrome.tabs.onUpdated.addListener(listener);

    // Timeout after 30 seconds
    setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      debugLog("[Popup] Tab load timeout");
      resolve();
    }, 30000);
  });
}

// ============================================
// FEEDBACK FUNCTIONALITY
// ============================================

let selectedFeedbackType = null;

function toggleFeedback() {
  const feedbackSection = document.getElementById("feedbackSection");
  const arrow = document.getElementById("feedbackArrow");

  if (feedbackSection.classList.contains("hidden")) {
    feedbackSection.classList.remove("hidden");
    arrow.textContent = "▲";
  } else {
    feedbackSection.classList.add("hidden");
    arrow.textContent = "▼";
  }
}

function selectFbType(button) {
  // Remove selected from all buttons
  document
    .querySelectorAll(".fb-type-btn")
    .forEach((btn) => btn.classList.remove("selected"));

  // Select this button
  button.classList.add("selected");
  selectedFeedbackType = button.dataset.type;

  // Show the form
  document.getElementById("feedbackForm").classList.remove("hidden");
}

async function submitFeedback() {
  const subject = document.getElementById("fbSubject").value.trim();
  const description = document.getElementById("fbDescription").value.trim();
  const submitBtn = document.getElementById("submitFbBtn");
  const statusDiv = document.getElementById("fbStatus");

  console.log("[Feedback] submitFeedback called");
  console.log("[Feedback] selectedFeedbackType:", selectedFeedbackType);
  console.log("[Feedback] subject:", subject);
  console.log("[Feedback] description length:", description.length);

  if (!selectedFeedbackType) {
    showFbStatus("Please select a feedback type", "error");
    return;
  }

  if (!subject) {
    showFbStatus("Please enter a subject", "error");
    return;
  }

  if (!description) {
    showFbStatus("Please enter a description", "error");
    return;
  }

  // Disable button
  submitBtn.disabled = true;
  submitBtn.textContent = "Submitting...";

  try {
    // Get current user info for submitted by
    const userInfo = currentUserId ? `User ID: ${currentUserId}` : "Unknown";

    // Build description with user info
    const fullDescription = `${description}\n\n--- Submitted via LinkedIn Extension ---\n${userInfo}`;

    console.log(
      "[Feedback] Sending message to background with type: CREATE_FEEDBACK"
    );

    // Create Feedback record via background script
    const response = await chrome.runtime.sendMessage({
      type: "CREATE_FEEDBACK",
      data: {
        Subject__c: subject.substring(0, 255),
        Feedback_Type__c: selectedFeedbackType,
        Description__c: fullDescription,
        Status__c: "New"
      }
    });

    console.log("[Feedback] Response from background:", response);

    if (response && response.success) {
      showFbStatus("✅ Feedback submitted! Thank you.", "success");

      // Reset form
      setTimeout(() => {
        document.getElementById("fbSubject").value = "";
        document.getElementById("fbDescription").value = "";
        document
          .querySelectorAll(".fb-type-btn")
          .forEach((btn) => btn.classList.remove("selected"));
        document.getElementById("feedbackForm").classList.add("hidden");
        selectedFeedbackType = null;
        statusDiv.classList.add("hidden");
      }, 2000);
    } else {
      const errorMsg = response?.error || "Failed to submit feedback";
      console.error("[Feedback] Submission failed:", errorMsg);
      throw new Error(errorMsg);
    }
  } catch (error) {
    console.error("[Feedback] Submission error:", error);
    debugLog("Feedback submission error:", error);
    showFbStatus("❌ Error: " + error.message, "error");
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Submit Feedback";
  }
}

function showFbStatus(message, type) {
  const statusDiv = document.getElementById("fbStatus");
  statusDiv.textContent = message;
  statusDiv.className = "fb-status " + type;
  statusDiv.classList.remove("hidden");
}
