// Background service worker
// Handles Salesforce OAuth (PKCE), API calls, and record creation

const CONFIG = {
  clientId:
    "3MVG9p1Q1BCe9GmCK.2GT3FP11uBOviHb5qJPJvlkCtUE52LJ_ODY9s2ea_B5E3Fw3xVeiYH3bxLOESNXIMHF",
  salesforceLoginUrl: "https://login.salesforce.com",
  defaults: {
    recordTypeId: "0125f000000a5IlAAI" // Production Candidate Record Type ID
  }
};

// Store note completion promise resolvers
const noteCompletionResolvers = new Map();

// ============================================
// PKCE Helpers (needed for background-driven OAuth)
// ============================================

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

async function generateCodeChallenge(verifier) {
  const encoder = new TextEncoder();
  const data = encoder.encode(verifier);
  const hash = await crypto.subtle.digest("SHA-256", data);
  const base64 = btoa(String.fromCharCode(...new Uint8Array(hash)));
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

// ============================================
// Background-driven OAuth flow
// Runs launchWebAuthFlow from the service worker so it survives popup close
// ============================================

async function startOAuthFlow() {
  console.log("[Background] Starting OAuth flow...");

  const codeVerifier = generateRandomString(128);
  const codeChallenge = await generateCodeChallenge(codeVerifier);
  const oauthState = generateRandomString(32);

  const redirectUri = `https://${chrome.runtime.id}.chromiumapp.org/oauth2`;
  const authUrl =
    `${CONFIG.salesforceLoginUrl}/services/oauth2/authorize?` +
    `response_type=code&` +
    `client_id=${encodeURIComponent(CONFIG.clientId)}&` +
    `redirect_uri=${encodeURIComponent(redirectUri)}&` +
    `code_challenge=${encodeURIComponent(codeChallenge)}&` +
    `code_challenge_method=S256&` +
    `state=${encodeURIComponent(oauthState)}&` +
    `prompt=login&` +
    `scope=${encodeURIComponent("api refresh_token")}`;

  console.log("[Background] Extension ID:", chrome.runtime.id);
  console.log("[Background] Redirect URI:", redirectUri);

  // Store PKCE state for the token exchange
  await chrome.storage.local.set({
    oauthInProgress: true,
    codeVerifier: codeVerifier,
    oauthState: oauthState,
    oauthTimestamp: Date.now()
  });

  // Try launchWebAuthFlow first, fall back to tab-based OAuth if it fails
  // (Edge sideloaded extensions don't support chrome.identity.launchWebAuthFlow)
  let redirectUrl;
  try {
    redirectUrl = await chrome.identity.launchWebAuthFlow({
      url: authUrl,
      interactive: true
    });
  } catch (launchError) {
    console.warn(
      "[Background] launchWebAuthFlow failed, using tab-based OAuth fallback:",
      launchError.message
    );
    redirectUrl = await startTabBasedOAuthFlow(
      authUrl,
      redirectUri,
      codeVerifier,
      oauthState
    );
    return; // Tab-based flow handles the callback internally
  }

  console.log(
    "[Background] launchWebAuthFlow returned:",
    redirectUrl ? "URL received" : "none"
  );

  if (!redirectUrl) {
    await chrome.storage.local.remove([
      "oauthInProgress",
      "codeVerifier",
      "oauthState",
      "oauthTimestamp"
    ]);
    throw new Error("OAuth cancelled or no redirect URL returned");
  }

  // Extract code, error, and state
  const urlObj = new URL(redirectUrl);
  const code = urlObj.searchParams.get("code");
  const error = urlObj.searchParams.get("error");
  const returnedState = urlObj.searchParams.get("state");

  // Validate state
  if (returnedState !== oauthState) {
    await chrome.storage.local.remove([
      "oauthInProgress",
      "codeVerifier",
      "oauthState",
      "oauthTimestamp"
    ]);
    throw new Error("OAuth state mismatch");
  }

  // Exchange code for tokens, passing codeVerifier directly (not from storage)
  // to avoid issues with service worker suspension clearing storage
  await handleOAuthCallback(redirectUrl, code, error, codeVerifier);
  console.log("[Background] OAuth flow completed successfully");
}

// Tab-based OAuth fallback for sideloaded Edge extensions
// Opens Salesforce login in a new tab and watches for the redirect
async function startTabBasedOAuthFlow(
  authUrl,
  redirectUri,
  codeVerifier,
  oauthState
) {
  return new Promise((resolve, reject) => {
    let oauthTabId = null;

    // Open Salesforce login in a new tab
    chrome.tabs.create({ url: authUrl }, (tab) => {
      oauthTabId = tab.id;
      console.log("[Background] OAuth tab opened:", oauthTabId);
    });

    // Listen for the tab navigating to our redirect URI
    const listener = (tabId, changeInfo) => {
      if (tabId !== oauthTabId || !changeInfo.url) return;

      const url = changeInfo.url;
      if (
        !url.startsWith(redirectUri) &&
        !url.includes("chromiumapp.org/oauth2")
      )
        return;

      console.log("[Background] Tab-based OAuth redirect captured");

      // Remove listener and close the tab
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.tabs.remove(oauthTabId).catch(() => {});

      try {
        const urlObj = new URL(url);
        const code = urlObj.searchParams.get("code");
        const error = urlObj.searchParams.get("error");
        const returnedState = urlObj.searchParams.get("state");

        if (returnedState !== oauthState) {
          chrome.storage.local.remove([
            "oauthInProgress",
            "codeVerifier",
            "oauthState",
            "oauthTimestamp"
          ]);
          reject(new Error("OAuth state mismatch"));
          return;
        }

        // Complete the token exchange
        handleOAuthCallback(url, code, error, codeVerifier)
          .then(() => {
            console.log("[Background] Tab-based OAuth completed successfully");
            resolve(url);
          })
          .catch(reject);
      } catch (e) {
        reject(e);
      }
    };

    chrome.tabs.onUpdated.addListener(listener);

    // Also handle tab being closed by user (cancellation)
    const removeListener = (tabId) => {
      if (tabId !== oauthTabId) return;
      chrome.tabs.onRemoved.removeListener(removeListener);
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.storage.local.remove([
        "oauthInProgress",
        "codeVerifier",
        "oauthState",
        "oauthTimestamp"
      ]);
      reject(new Error("OAuth cancelled - login tab was closed"));
    };

    chrome.tabs.onRemoved.addListener(removeListener);

    // Timeout after 5 minutes
    setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.tabs.onRemoved.removeListener(removeListener);
      if (oauthTabId) {
        chrome.tabs.remove(oauthTabId).catch(() => {});
      }
      chrome.storage.local.remove([
        "oauthInProgress",
        "codeVerifier",
        "oauthState",
        "oauthTimestamp"
      ]);
      reject(new Error("OAuth timeout - please try again"));
    }, 300000);
  });
}

// ============================================
// Unified Message Listener
// ============================================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const action = message.action;

  // Start OAuth from background (popup delegates here to survive popup close)
  if (action === "startOAuth") {
    startOAuthFlow()
      .then(() => sendResponse({ success: true }))
      .catch((error) => {
        console.error("[Background] startOAuth error:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // OAuth callback from popup (legacy - kept for compatibility)
  if (action === "oauthCallback") {
    handleOAuthCallback(message.url, message.code, message.error)
      .then(() => {
        sendResponse({ success: true });
      })
      .catch((error) => {
        console.error("[Background] OAuth callback error:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // Open popup in a new window (from content script button)
  if (action === "openPopup") {
    const sourceTabId = sender.tab?.id;
    const sourceTabUrl = sender.tab?.url;
    const profileData = message.profileData || null;

    chrome.storage.local.set(
      {
        sourceTabId: sourceTabId,
        sourceTabUrl: sourceTabUrl,
        capturedProfileData: profileData
      },
      () => {
        chrome.windows.create(
          {
            url: chrome.runtime.getURL("popup.html"),
            type: "popup",
            width: 420,
            height: 650,
            focused: true
          },
          () => {
            if (chrome.runtime.lastError) {
              console.error(
                "[Background] Failed to create window:",
                chrome.runtime.lastError
              );
              sendResponse({
                success: false,
                error: chrome.runtime.lastError.message
              });
            } else {
              sendResponse({ success: true });
            }
          }
        );
      }
    );
    return true;
  }

  if (action === "showPopup") {
    chrome.storage.local.set({ pendingProfileData: message.data });
    sendResponse({ success: true });
    return true;
  }

  // Create candidate (legacy - without contact info)
  if (action === "createCandidate") {
    handleCreateCandidate(message.data)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("[Background] createCandidate error:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // Create candidate with contact info (email, phone, etc.)
  if (action === "createCandidateWithContact") {
    handleCreateCandidateWithContact(message.data)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("[Background] createCandidateWithContact error:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // Force-save candidate even if Salesforce duplicate rules flag it
  if (action === "createCandidateWithContactForce") {
    handleCreateCandidateWithContact(message.data, true)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error(
          "[Background] createCandidateWithContactForce error:",
          error
        );
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // Create follow-up Task linked to a Candidate
  if (action === "createFollowUpTask") {
    handleCreateFollowUpTask(message.data)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("[Background] createFollowUpTask error:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // Create Interview record linked to a Candidate
  if (action === "createInterview") {
    handleCreateInterview(message.data)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("[Background] createInterview error:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // Handle note operation completion from Salesforce
  if (action === "NOTE_OPERATION_COMPLETE") {
    const resolver = noteCompletionResolvers.get("current");
    if (resolver) {
      resolver({ success: message.status === "NOTE_SAVED" });
      noteCompletionResolvers.delete("current");
    }
    sendResponse({ success: true });
    return true;
  }

  // Open note modal in Salesforce tab
  if (action === "OPEN_NOTE_IN_SF") {
    openNoteInSalesforce(message.tabId, message.recordId)
      .then(sendResponse)
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // Attempt token refresh (called by popup when access token is expired)
  if (action === "refreshAuth") {
    refreshAccessToken()
      .then((newToken) =>
        sendResponse({ success: true, accessToken: newToken })
      )
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // Feedback submission (uses message.type instead of message.action)
  if (message.type === "CREATE_FEEDBACK") {
    handleCreateFeedback(message.data)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("[Background] CREATE_FEEDBACK error:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // Fetch picklist values for a given object field (used to populate dynamic dropdowns)
  if (action === "getFieldPicklistValues") {
    getFieldPicklistValues(message.objectName, message.fieldName)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // Fetch active standard Salesforce users for the recruiter lookup dropdown
  if (action === "getActiveUsers") {
    getActiveUsers()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // Batch create candidates (from pipeline-content.js and search-content.js)
  if (action === "batchCreateCandidates") {
    handleBatchCreateCandidates(message.candidates, sender.tab?.id)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("[Background] batchCreateCandidates error:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  sendResponse({ success: false, error: "Unknown action" });
  return true;
});

// ============================================
// OAuth Token Exchange (PKCE)
// ============================================

async function handleOAuthCallback(url, authCode, error, directCodeVerifier) {
  const cleanupKeys = [
    "oauthInProgress",
    "codeVerifier",
    "oauthState",
    "oauthTimestamp"
  ];

  try {
    const stored = await chrome.storage.local.get([
      "oauthInProgress",
      "codeVerifier",
      "oauthTimestamp"
    ]);

    // Use directly-passed codeVerifier (from startOAuthFlow) if available,
    // fall back to storage value
    const codeVerifier = directCodeVerifier || stored.codeVerifier;
    const oauthTimestamp = stored.oauthTimestamp;

    if (!directCodeVerifier && !stored.oauthInProgress) {
      throw new Error("No OAuth flow in progress");
    }

    // Check if OAuth flow is stale (> 10 minutes old)
    if (oauthTimestamp && Date.now() - oauthTimestamp > 600000) {
      await chrome.storage.local.remove(cleanupKeys);
      throw new Error("OAuth flow expired. Please try again.");
    }

    if (error) {
      await chrome.storage.local.remove(cleanupKeys);
      throw new Error("Salesforce authorization denied: " + error);
    }

    if (!authCode) {
      throw new Error("No authorization code received");
    }

    // Exchange code for access token with PKCE verifier
    const redirectUri = `https://${chrome.runtime.id}.chromiumapp.org/oauth2`;
    const tokenUrl = `${CONFIG.salesforceLoginUrl}/services/oauth2/token`;

    const tokenResponse = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: CONFIG.clientId,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier
      })
    });

    if (!tokenResponse.ok) {
      const errorBody = await tokenResponse.text();
      console.error(
        "[Background] Token exchange failed:",
        tokenResponse.status,
        errorBody
      );
      // Store error details so popup can display them
      await chrome.storage.local.set({
        lastOAuthError: `Status ${tokenResponse.status}: ${errorBody}`
      });
      await chrome.storage.local.remove(cleanupKeys);
      throw new Error(
        `Token exchange failed (${tokenResponse.status}): ${errorBody}`
      );
    }

    const tokenData = await tokenResponse.json();
    const accessToken = tokenData.access_token;
    const instanceUrl = tokenData.instance_url;
    const refreshToken = tokenData.refresh_token;

    // Get user ID
    const userResponse = await fetch(
      `${instanceUrl}/services/oauth2/userinfo`,
      {
        headers: { Authorization: `Bearer ${accessToken}` }
      }
    );

    if (!userResponse.ok) {
      throw new Error("Failed to fetch user info");
    }

    const userData = await userResponse.json();
    if (!userData.user_id) {
      throw new Error("User info response missing user_id");
    }

    // Store credentials (including refresh token and user name for Interviewer field)
    const storageData = {
      accessToken,
      instanceUrl,
      userId: userData.user_id,
      userName: userData.name || "" // Full name for Interviewer_s__c picklist
    };
    if (refreshToken) {
      storageData.refreshToken = refreshToken;
    }
    await chrome.storage.local.set(storageData);

    // Clean up OAuth state
    await chrome.storage.local.remove(cleanupKeys);
  } catch (error) {
    console.error("[Background] OAuth error:", error.message);
    await chrome.storage.local.set({ lastOAuthError: error.message });
    await chrome.storage.local.remove(cleanupKeys);
    throw error;
  }
}

// ============================================
// Token Refresh
// ============================================

async function refreshAccessToken() {
  const stored = await chrome.storage.local.get(["refreshToken"]);

  if (!stored.refreshToken) {
    throw new Error("No refresh token available. Please re-authenticate.");
  }

  const tokenUrl = `${CONFIG.salesforceLoginUrl}/services/oauth2/token`;

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: CONFIG.clientId,
      refresh_token: stored.refreshToken
    })
  });

  if (!response.ok) {
    // Refresh token may be revoked -- clear everything
    await chrome.storage.local.remove([
      "accessToken",
      "instanceUrl",
      "userId",
      "refreshToken"
    ]);
    throw new Error("Session expired. Please re-authenticate.");
  }

  const tokenData = await response.json();

  const storageUpdate = {
    accessToken: tokenData.access_token,
    instanceUrl:
      tokenData.instance_url ||
      (await chrome.storage.local.get(["instanceUrl"])).instanceUrl
  };
  if (tokenData.refresh_token) {
    storageUpdate.refreshToken = tokenData.refresh_token;
  }
  await chrome.storage.local.set(storageUpdate);

  return tokenData.access_token;
}

// Wrapper for API calls with automatic token refresh on 401
async function authenticatedFetch(url, options = {}) {
  const stored = await chrome.storage.local.get(["accessToken"]);

  if (!stored.accessToken) {
    throw new Error("Not authenticated. Click extension icon to connect.");
  }

  const headers = {
    ...options.headers,
    Authorization: `Bearer ${stored.accessToken}`
  };

  let response = await fetch(url, { ...options, headers });

  // If 401, try refreshing the token once
  if (response.status === 401) {
    try {
      const newToken = await refreshAccessToken();
      headers.Authorization = `Bearer ${newToken}`;
      response = await fetch(url, { ...options, headers });
    } catch (refreshError) {
      throw new Error("Session expired. Please re-authenticate.");
    }
  }

  return response;
}

// ============================================
// Record Creation Handlers
// ============================================

// Fetch active picklist values for an object field via the UI API
async function getFieldPicklistValues(objectName, fieldName) {
  const stored = await chrome.storage.local.get(["instanceUrl"]);
  if (!stored.instanceUrl) throw new Error("Not authenticated");

  const response = await authenticatedFetch(
    `${stored.instanceUrl}/services/data/v59.0/ui-api/object-info/${objectName}`
  );

  if (!response.ok) throw new Error("Failed to fetch field metadata");

  const objInfo = await response.json();
  const fieldInfo = objInfo.fields?.[fieldName];
  if (!fieldInfo) throw new Error(`Field ${fieldName} not found on ${objectName}`);

  const values = (fieldInfo.picklistValues || [])
    .filter((v) => v.active)
    .map((v) => ({ label: v.label, value: v.value }));

  return { success: true, values };
}

// Query all active standard users — used to populate the "Test As Recruiter" dropdown
async function getActiveUsers() {
  const stored = await chrome.storage.local.get(["instanceUrl"]);
  if (!stored.instanceUrl) throw new Error("Not authenticated");

  const q = encodeURIComponent(
    "SELECT Id, Name FROM User WHERE IsActive = true AND UserType = 'Standard' ORDER BY Name"
  );
  const response = await authenticatedFetch(
    `${stored.instanceUrl}/services/data/v59.0/query/?q=${q}`
  );
  if (!response.ok) throw new Error("Failed to fetch users");

  const result = await response.json();
  const values = result.records.map((u) => ({ label: u.Name, value: u.Name }));
  return { success: true, values };
}

async function getCandidateRecordTypeId(instanceUrl) {
  // First try: get Record Types available to the current user via UI API
  try {
    const response = await authenticatedFetch(
      `${instanceUrl}/services/data/v59.0/ui-api/object-info/Candidate__c`
    );
    if (response.ok) {
      const objInfo = await response.json();
      const rtInfos = objInfo.recordTypeInfos || {};
      // Find "Candidate" record type (skip Master)
      for (const rtId of Object.keys(rtInfos)) {
        const rt = rtInfos[rtId];
        if (rt.available && rt.name === "Candidate" && !rt.master) {
          console.log("[Background] Resolved Candidate RT via UI API:", rtId);
          return rtId;
        }
      }
      // If no "Candidate" named RT, use the default
      for (const rtId of Object.keys(rtInfos)) {
        const rt = rtInfos[rtId];
        if (rt.available && rt.defaultRecordTypeMapping && !rt.master) {
          console.log("[Background] Using default RT via UI API:", rtId);
          return rtId;
        }
      }
    }
  } catch (e) {
    console.warn("[Background] UI API record type lookup failed:", e.message);
  }

  // Fallback: SOQL query
  try {
    const query = encodeURIComponent(
      "SELECT Id FROM RecordType WHERE SobjectType = 'Candidate__c' AND Name = 'Candidate' AND IsActive = true LIMIT 1"
    );
    const response = await authenticatedFetch(
      `${instanceUrl}/services/data/v59.0/query/?q=${query}`
    );
    if (response.ok) {
      const result = await response.json();
      if (result.totalSize > 0) {
        console.log(
          "[Background] Resolved Candidate RT via SOQL:",
          result.records[0].Id
        );
        return result.records[0].Id;
      }
    }
  } catch (e) {
    console.warn("[Background] SOQL record type lookup failed:", e.message);
  }

  // No valid record type found — return null so callers omit RecordTypeId
  // and Salesforce will use the org default
  console.warn(
    "[Background] No accessible Candidate Record Type found; RecordTypeId will be omitted"
  );
  return null;
}

// Create candidate with contact info (email, phone, linkedinUrl)
async function handleCreateCandidateWithContact(data, allowSave = false) {
  const stored = await chrome.storage.local.get(["instanceUrl"]);

  if (!stored.instanceUrl) {
    throw new Error("Not authenticated. Click extension icon to connect.");
  }

  const {
    firstName,
    lastName,
    email,
    phone,
    linkedinUrl,
    notes,
    agency,
    position,
    status,
    nextStep,
    overrideRecruiterName
  } = data;

  // Step 1: Create Contact WITH email, phone, and birthdate
  const contactBody = {
    FirstName: firstName,
    LastName: lastName
  };

  if (email) {
    contactBody.Email = email;
    contactBody.Personal_Email__c = email;
  }
  if (phone) {
    contactBody.Phone = phone;
  }

  const contactHeaders = { "Content-Type": "application/json" };
  if (allowSave) {
    contactHeaders["Sforce-Duplicate-Rule-Header"] = "allowSave=true";
  }

  const contactResponse = await authenticatedFetch(
    `${stored.instanceUrl}/services/data/v59.0/sobjects/Contact`,
    {
      method: "POST",
      headers: contactHeaders,
      body: JSON.stringify(contactBody)
    }
  );

  const contactResult = await contactResponse.json();

  if (!contactResponse.ok || !contactResult.success) {
    const errors = Array.isArray(contactResult) ? contactResult : [];
    const isDuplicateError = errors.some(
      (e) => e.errorCode === "DUPLICATES_DETECTED"
    );
    const errorMsg = errors.length
      ? errors.map((e) => e.message).join(", ")
      : contactResult.message || "Contact creation failed";
    if (isDuplicateError) {
      return { success: false, isDuplicate: true, error: errorMsg };
    }
    throw new Error(errorMsg);
  }

  // Step 2: Create Candidate with LinkedIn URL
  const userInfo = await chrome.storage.local.get(["userId"]);
  if (!userInfo.userId) {
    throw new Error(
      "Unable to create candidate: User authentication incomplete. Please reconnect to Salesforce."
    );
  }

  // Determine Recruiter__c (User lookup)
  const storedUser = await chrome.storage.local.get(["userName"]);
  // Admin users can override the recruiter name via the "Test As" dropdown
  const effectiveUserName = overrideRecruiterName || storedUser.userName || "";

  let recruiterLookupId = userInfo.userId;

  // If overriding (admin test mode), look up the target recruiter's User ID by exact name
  if (overrideRecruiterName) {
    try {
      const rResp = await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/query/?q=` +
          encodeURIComponent(
            `SELECT Id FROM User WHERE Name = '${overrideRecruiterName}' LIMIT 1`
          )
      );
      if (rResp.ok) {
        const rResult = await rResp.json();
        if (rResult.totalSize > 0) {
          recruiterLookupId = rResult.records[0].Id;
        }
      }
    } catch (e) {
      console.error(
        "[Background] Failed to look up impersonated recruiter ID:",
        e.message
      );
    }
  }

  // Determine Sales Manager - explicit UI override takes priority, then per-recruiter rules
  let salesManagerPicklistValue = "House";
  let salesManagerLookupId = userInfo.userId;

  if (data.overrideSalesManager) {
    // Recruiter chose SM explicitly in the popup (e.g. Amy Johnston)
    salesManagerPicklistValue = data.overrideSalesManager;
    try {
      const smResp = await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/query/?q=` +
          encodeURIComponent(
            `SELECT Id FROM User WHERE Name LIKE '%${data.overrideSalesManager}%' LIMIT 1`
          )
      );
      if (smResp.ok) {
        const smResult = await smResp.json();
        if (smResult.totalSize > 0) {
          salesManagerLookupId = smResult.records[0].Id;
        }
      }
    } catch (e) {
      console.error("[Background] Failed to look up SM user ID:", e.message);
    }
  } else if (effectiveUserName.toLowerCase().includes("kyu lee")) {
    // Kyu Lee recruits under Sales Manager Susan Kim-Chow
    salesManagerPicklistValue = "Susan Kim-Chow";
    try {
      const smResp = await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/query/?q=` +
          encodeURIComponent(
            "SELECT Id FROM User WHERE Name LIKE '%Susan Kim%' LIMIT 1"
          )
      );
      if (smResp.ok) {
        const smResult = await smResp.json();
        if (smResult.totalSize > 0) {
          salesManagerLookupId = smResult.records[0].Id;
        }
      }
    } catch (e) {
      console.error(
        "[Background] Failed to look up Susan Kim-Chow user ID:",
        e.message
      );
    }
  }

  // Dynamically resolve the Record Type ID for the current user
  const recordTypeId = await getCandidateRecordTypeId(stored.instanceUrl);

  const candidateBody = {
    Name: `${firstName} ${lastName}`,
    First_Name__c: firstName,
    Last_Name__c: lastName,
    Agency__c: agency || "A157",
    Position__c: position || "Agent",
    Status__c: status || "Lead",
    Next_Step__c: nextStep || "F/up to schedule AI",
    Type__c: "Candidate",
    Recruiter__c: recruiterLookupId,
    Sales_Manager__c: salesManagerPicklistValue,
    Sales_Manager_User_Lookup__c: salesManagerLookupId,
    ...(recordTypeId ? { RecordTypeId: recordTypeId } : {}),
    Contact__c: contactResult.id
  };

  if (email) {
    candidateBody.Email__c = email;
  }
  if (phone) {
    candidateBody.Mobile__c = phone;
  }
  if (linkedinUrl) {
    candidateBody.Website__c = linkedinUrl;
  }

  const candidateHeaders = { "Content-Type": "application/json" };
  if (allowSave) {
    candidateHeaders["Sforce-Duplicate-Rule-Header"] = "allowSave=true";
  }

  try {
    const candidateResponse = await authenticatedFetch(
      `${stored.instanceUrl}/services/data/v59.0/sobjects/Candidate__c`,
      {
        method: "POST",
        headers: candidateHeaders,
        body: JSON.stringify(candidateBody)
      }
    );

    const candidateResult = await candidateResponse.json();

    if (candidateResponse.ok && candidateResult.success) {
      // Note creation now handled via Salesforce UI modal (not API)
      return {
        success: true,
        candidateId: candidateResult.id,
        contactId: contactResult.id,
        recordUrl: `${stored.instanceUrl}/lightning/r/Candidate__c/${candidateResult.id}/view`
      };
    } else {
      const errors = Array.isArray(candidateResult) ? candidateResult : [];
      const isDuplicateError = errors.some(
        (e) => e.errorCode === "DUPLICATES_DETECTED"
      );
      const errorMsg = errors.length
        ? errors.map((e) => e.message).join(", ")
        : candidateResult.message || "Candidate creation failed";

      if (isDuplicateError) {
        // Clean up the Contact we just created so "Save Anyway" can start fresh
        try {
          await authenticatedFetch(
            `${stored.instanceUrl}/services/data/v59.0/sobjects/Contact/${contactResult.id}`,
            { method: "DELETE" }
          );
        } catch (cleanupError) {
          console.error(
            "[Background] Failed to clean up contact after candidate duplicate"
          );
        }
        return { success: false, isDuplicate: true, error: errorMsg };
      }

      throw new Error(errorMsg);
    }
  } catch (candidateError) {
    // Clean up orphaned Contact if Candidate creation fails
    try {
      await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/sobjects/Contact/${contactResult.id}`,
        { method: "DELETE" }
      );
    } catch (cleanupError) {
      console.error("[Background] Failed to clean up orphaned contact");
    }
    throw candidateError;
  }
}

// Helper: Create ContentNote linked to a record via multipart/form-data upload
// Uses the same ContentVersion approach as the LWC "New Note" button,
// but sends raw bytes via multipart instead of JSON (avoids base64 encoding issues)
async function createContentNote(instanceUrl, parentRecordId, noteContent) {
  // HTML-encode content and wrap in <p> tags (same as Apex createNoteWithLink)
  const encoded = noteContent
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
  const htmlContent = "<p>" + encoded.replace(/\n/g, "</p><p>") + "</p>";

  // Auto-generate title from first 50 chars of content
  const title =
    noteContent.length > 50
      ? noteContent.substring(0, 50) + "..."
      : noteContent;

  // Build multipart/form-data request (Salesforce recommended for binary uploads)
  const boundary = "----FormBoundary" + Date.now();

  // Part 1: JSON metadata for the ContentVersion fields
  const metadata = JSON.stringify({
    Title: title,
    PathOnClient: title + ".snote",
    FirstPublishLocationId: parentRecordId
  });

  // Part 2: The actual note content as raw bytes (UTF-8 HTML)
  const encoder = new TextEncoder();
  const htmlBytes = encoder.encode(htmlContent);

  // Assemble multipart body
  const parts = [
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="entity_content"\r\n` +
      `Content-Type: application/json\r\n\r\n` +
      metadata +
      `\r\n`,
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="VersionData"; filename="${title}.snote"\r\n` +
      `Content-Type: text/html; charset=UTF-8\r\n\r\n`
  ];

  // Combine text parts + binary data + closing boundary
  const textEncoder = new TextEncoder();
  const part1Bytes = textEncoder.encode(parts[0]);
  const part2HeaderBytes = textEncoder.encode(parts[1]);
  const closingBytes = textEncoder.encode(`\r\n--${boundary}--`);

  const bodyBuffer = new Uint8Array(
    part1Bytes.length +
      part2HeaderBytes.length +
      htmlBytes.length +
      closingBytes.length
  );
  let offset = 0;
  bodyBuffer.set(part1Bytes, offset);
  offset += part1Bytes.length;
  bodyBuffer.set(part2HeaderBytes, offset);
  offset += part2HeaderBytes.length;
  bodyBuffer.set(htmlBytes, offset);
  offset += htmlBytes.length;
  bodyBuffer.set(closingBytes, offset);

  const noteResponse = await authenticatedFetch(
    `${instanceUrl}/services/data/v59.0/sobjects/ContentVersion`,
    {
      method: "POST",
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`
      },
      body: bodyBuffer.buffer
    }
  );

  const noteResult = await noteResponse.json();

  if (!noteResponse.ok) {
    const errorMsg = Array.isArray(noteResult)
      ? noteResult.map((e) => e.message).join(", ")
      : noteResult.message || "Note creation failed";
    throw new Error(errorMsg);
  }

  return {
    success: true,
    contentDocumentId: noteResult.id
  };
}

// Legacy handler (backward compatibility - without contact info)
async function handleCreateCandidate(data) {
  const stored = await chrome.storage.local.get(["instanceUrl"]);

  if (!stored.instanceUrl) {
    throw new Error("Not authenticated. Click extension icon to connect.");
  }

  const { firstName, lastName, agency, position, status, nextStep } = data;

  const userInfo = await chrome.storage.local.get(["userId"]);
  if (!userInfo.userId) {
    throw new Error(
      "Unable to create candidate: User authentication incomplete. Please reconnect to Salesforce."
    );
  }

  // Step 1: Create Contact
  const contactResponse = await authenticatedFetch(
    `${stored.instanceUrl}/services/data/v59.0/sobjects/Contact`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ FirstName: firstName, LastName: lastName })
    }
  );

  const contactResult = await contactResponse.json();

  if (!contactResponse.ok || !contactResult.success) {
    const errorMsg = contactResult.length
      ? contactResult.map((e) => e.message).join(", ")
      : contactResult.message || "Contact creation failed";
    throw new Error(errorMsg);
  }

  // Determine Sales Manager for legacy path
  const legacyStoredUser = await chrome.storage.local.get(["userName"]);
  const legacyUserName = legacyStoredUser.userName || "";
  let legacySalesManagerPicklist = "House";
  let legacySalesManagerLookupId = userInfo.userId;

  if (legacyUserName.toLowerCase().includes("kyu lee")) {
    legacySalesManagerPicklist = "Susan Kim-Chow";
    try {
      const smResp = await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/query/?q=` +
          encodeURIComponent(
            "SELECT Id FROM User WHERE Name LIKE '%Susan Kim%' LIMIT 1"
          )
      );
      if (smResp.ok) {
        const smResult = await smResp.json();
        if (smResult.totalSize > 0) {
          legacySalesManagerLookupId = smResult.records[0].Id;
        }
      }
    } catch (e) {
      console.error(
        "[Background] Failed to look up Susan Kim-Chow user ID:",
        e.message
      );
    }
  }

  // Step 2: Create Candidate
  const legacyRecordTypeId = await getCandidateRecordTypeId(stored.instanceUrl);
  try {
    const candidateResponse = await authenticatedFetch(
      `${stored.instanceUrl}/services/data/v59.0/sobjects/Candidate__c`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          Name: `${firstName} ${lastName}`,
          First_Name__c: firstName,
          Last_Name__c: lastName,
          Agency__c: agency,
          Position__c: position,
          Status__c: status,
          Next_Step__c: nextStep,
          Type__c: "Candidate",
          Recruiter__c: userInfo.userId,
          Sales_Manager__c: legacySalesManagerPicklist,
          Sales_Manager_User_Lookup__c: legacySalesManagerLookupId,
          ...(legacyRecordTypeId ? { RecordTypeId: legacyRecordTypeId } : {}),
          Contact__c: contactResult.id
        })
      }
    );

    const candidateResult = await candidateResponse.json();

    if (candidateResponse.ok && candidateResult.success) {
      return {
        success: true,
        candidateId: candidateResult.id,
        recordUrl: `${stored.instanceUrl}/lightning/r/Candidate__c/${candidateResult.id}/view`
      };
    } else {
      const errorMsg = candidateResult.length
        ? candidateResult.map((e) => e.message).join(", ")
        : candidateResult.message || "Candidate creation failed";
      throw new Error(errorMsg);
    }
  } catch (candidateError) {
    // Clean up orphaned Contact if Candidate creation fails
    try {
      await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/sobjects/Contact/${contactResult.id}`,
        { method: "DELETE" }
      );
    } catch (cleanupError) {
      console.error("[Background] Failed to clean up orphaned contact");
    }
    throw candidateError;
  }
}

// ============================================
// Follow-Up Task Handler
// ============================================

async function handleCreateFollowUpTask(data) {
  const stored = await chrome.storage.local.get(["instanceUrl", "userId"]);

  if (!stored.instanceUrl) {
    throw new Error("Not authenticated. Click extension icon to connect.");
  }

  if (!stored.userId) {
    throw new Error("User ID not found. Please reconnect to Salesforce.");
  }

  const { candidateId, contactId, candidateName, activityDate } = data;

  if (!candidateId) {
    throw new Error("Candidate ID is required to create a follow-up task.");
  }

  if (!activityDate) {
    throw new Error("Activity date is required.");
  }

  const taskBody = {
    Subject: "Follow Up Call - " + (candidateName || "Candidate"),
    TaskSubtype: "Call",
    Status: "Not Started",
    Priority: "Normal",
    OwnerId: stored.userId,
    WhatId: candidateId,
    ActivityDate: activityDate
  };

  if (contactId) {
    taskBody.WhoId = contactId;
  }

  const taskResponse = await authenticatedFetch(
    `${stored.instanceUrl}/services/data/v59.0/sobjects/Task`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(taskBody)
    }
  );

  const taskResult = await taskResponse.json();

  if (taskResponse.ok && taskResult.success) {
    return {
      success: true,
      taskId: taskResult.id
    };
  } else {
    const errorMsg = taskResult.length
      ? taskResult.map((e) => e.message).join(", ")
      : taskResult.message || "Task creation failed";
    throw new Error(errorMsg);
  }
}

// ============================================
// Interview Handler
// ============================================

async function handleCreateInterview(data) {
  const stored = await chrome.storage.local.get([
    "instanceUrl",
    "userId",
    "userName"
  ]);

  if (!stored.instanceUrl) {
    throw new Error("Not authenticated. Click extension icon to connect.");
  }

  if (!stored.userId) {
    throw new Error("User ID not found. Please reconnect to Salesforce.");
  }

  const { candidateId, interviewType, dateTimeScheduled } = data;

  if (!candidateId) {
    throw new Error("Candidate ID is required to create an interview.");
  }

  if (!dateTimeScheduled) {
    throw new Error("Date and time are required.");
  }

  const interviewBody = {
    Candidate__c: candidateId,
    Date_Time_Scheduled__c: dateTimeScheduled,
    Interview_Type__c: interviewType || "Ci-First",
    Interviewer_s__c: stored.userName || "" // Multi-select picklist with user's full name
  };

  const interviewResponse = await authenticatedFetch(
    `${stored.instanceUrl}/services/data/v59.0/sobjects/Interview__c`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(interviewBody)
    }
  );

  const interviewResult = await interviewResponse.json();

  if (interviewResponse.ok && interviewResult.success) {
    return {
      success: true,
      interviewId: interviewResult.id
    };
  } else {
    const errorMsg = interviewResult.length
      ? interviewResult.map((e) => e.message).join(", ")
      : interviewResult.message || "Interview creation failed";
    throw new Error(errorMsg);
  }
}

// ============================================
// Note Modal Integration (Salesforce UI)
// ============================================

async function openNoteInSalesforce(tabId, recordId) {
  console.log("[Background] Opening note modal in SF tab:", tabId);

  try {
    // Inject the salesforce-content.js if not already loaded
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tabId },
        files: ["salesforce-content.js"]
      });
      console.log("[Background] Salesforce content script injected");
    } catch (injectError) {
      console.log(
        "[Background] Content script already loaded or injection failed:",
        injectError
      );
    }

    // Wait for script to initialize
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Send message to content script to open note modal
    const response = await chrome.tabs.sendMessage(tabId, {
      action: "OPEN_NOTE_MODAL",
      recordId: recordId
    });

    console.log("[Background] Note modal trigger response:", response);

    // Return promise that resolves when note is saved/cancelled
    return new Promise((resolve) => {
      noteCompletionResolvers.set("current", resolve);

      // Timeout after 60 seconds
      setTimeout(() => {
        if (noteCompletionResolvers.has("current")) {
          noteCompletionResolvers.delete("current");
          resolve({
            success: false,
            error: "Timeout waiting for note completion"
          });
        }
      }, 60000);
    });
  } catch (error) {
    console.error("[Background] Error opening note modal:", error);
    throw error;
  }
}

// ============================================
// Feedback Handler
// ============================================

async function handleCreateFeedback(data) {
  const stored = await chrome.storage.local.get(["instanceUrl"]);

  if (!stored.instanceUrl) {
    throw new Error("Not authenticated. Please connect to Salesforce first.");
  }

  const feedbackBody = {
    Subject__c: data.Subject__c,
    Feedback_Type__c: data.Feedback_Type__c,
    Description__c: data.Description__c,
    Status__c: data.Status__c || "New"
  };

  const feedbackResponse = await authenticatedFetch(
    `${stored.instanceUrl}/services/data/v59.0/sobjects/Feedback__c`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(feedbackBody)
    }
  );

  const feedbackResult = await feedbackResponse.json();

  if (feedbackResponse.ok && feedbackResult.success) {
    return {
      success: true,
      feedbackId: feedbackResult.id
    };
  } else {
    const errorMsg = feedbackResult.length
      ? feedbackResult.map((e) => e.message).join(", ")
      : feedbackResult.message || "Feedback creation failed";
    throw new Error(errorMsg);
  }
}

// ============================================
// Batch Candidate Creation (Pipeline & Search Import)
// ============================================

async function handleBatchCreateCandidates(candidates, sourceTabId) {
  if (!candidates || candidates.length === 0) {
    return { success: true, results: [] };
  }

  const results = [];
  const total = candidates.length;

  for (let i = 0; i < total; i++) {
    const candidate = candidates[i];
    const name = `${candidate.firstName} ${candidate.lastName}`.trim();

    // Send progress update to the content script
    if (sourceTabId) {
      chrome.tabs
        .sendMessage(sourceTabId, {
          action: "batchProgress",
          current: i + 1,
          total,
          name,
          status: "processing"
        })
        .catch(() => {});
    }

    try {
      const stored = await chrome.storage.local.get(["instanceUrl"]);
      if (!stored.instanceUrl) {
        throw new Error("Not authenticated. Click extension icon to connect.");
      }

      // Duplicate check by LinkedIn URL
      let isDuplicate = false;
      if (candidate.linkedinUrl) {
        const dupeQuery = encodeURIComponent(
          `SELECT Id FROM Candidate__c WHERE Website__c = '${candidate.linkedinUrl}' LIMIT 1`
        );
        try {
          const dupeResp = await authenticatedFetch(
            `${stored.instanceUrl}/services/data/v59.0/query/?q=${dupeQuery}`
          );
          if (dupeResp.ok) {
            const dupeResult = await dupeResp.json();
            isDuplicate = dupeResult.totalSize > 0;
          }
        } catch (e) {
          console.warn("[Background] Duplicate check failed:", e.message);
        }
      }

      if (isDuplicate) {
        results.push({ name, status: "duplicate" });
        continue;
      }

      // Create candidate + contact
      const createResult = await handleCreateCandidateWithContact({
        firstName: candidate.firstName,
        lastName: candidate.lastName,
        linkedinUrl: candidate.linkedinUrl || "",
        status: candidate.status || "Lead",
        headline: candidate.headline || "",
        email: "",
        phone: "",
        agency: "A157",
        position: "Agent",
        nextStep: "F/up to schedule AI"
      });

      const result = {
        name,
        status: "created",
        candidateId: createResult.candidateId,
        contactId: createResult.contactId,
        recordUrl: createResult.recordUrl
      };

      // Post-import: Follow-Up Call — uses per-candidate date saved in the modal
      if (candidate.needsFollowUp && candidate.followUpDate) {
        try {
          await handleCreateFollowUpTask({
            candidateId:   createResult.candidateId,
            contactId:     createResult.contactId,
            candidateName: name,
            activityDate:  candidate.followUpDate
          });
          result.followUpCreated = true;
        } catch (e) {
          console.warn("[Background] Follow-up task failed for", name, ":", e.message);
          result.followUpError = e.message;
        }
      }

      // Post-import: Interview — uses per-candidate type/date/time saved in the modal
      if (candidate.needsInterview && candidate.interviewDate) {
        try {
          const time = candidate.interviewTime || "10:00";
          await handleCreateInterview({
            candidateId:       createResult.candidateId,
            candidateName:     name,
            interviewType:     candidate.interviewType || "Ci-First",
            dateTimeScheduled: `${candidate.interviewDate}T${time}:00.000Z`
          });
          result.interviewCreated = true;
        } catch (e) {
          console.warn("[Background] Interview creation failed for", name, ":", e.message);
          result.interviewError = e.message;
        }
      }

      // Post-import: Note — uses per-candidate text saved in the modal
      if (candidate.needsNote && candidate.noteText) {
        try {
          await createContentNote(stored.instanceUrl, createResult.candidateId, candidate.noteText);
          result.noteCreated = true;
        } catch (e) {
          console.warn("[Background] Note creation failed for", name, ":", e.message);
          result.noteError = e.message;
        }
      }

      results.push(result);
    } catch (error) {
      console.error("[Background] Batch create error for", name, ":", error.message);
      results.push({ name, status: "error", error: error.message });
    }
  }

  return { success: true, results };
}

// ============================================
// Extension Installation
// ============================================

chrome.runtime.onInstalled.addListener(() => {
  console.log("LinkedIn to Salesforce extension installed");
});
