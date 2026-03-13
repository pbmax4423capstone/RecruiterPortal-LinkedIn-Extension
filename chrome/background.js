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

  // Call launchWebAuthFlow from the service worker (survives popup close)
  const redirectUrl = await chrome.identity.launchWebAuthFlow({
    url: authUrl,
    interactive: true
  });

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

  // Batch create candidates (from search/pipeline content scripts)
  if (action === "batchCreateCandidates") {
    handleBatchCreateCandidates(message.candidates, sender.tab?.id)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("[Background] batchCreateCandidates error:", error);
        sendResponse({ success: false, error: error.message });
      });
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

// Dynamically resolve the Candidate Record Type ID for the current user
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

  // Last resort: use the hardcoded ID
  console.warn("[Background] Using hardcoded Record Type ID as fallback");
  return CONFIG.defaults.recordTypeId;
}

// Create candidate with contact info (email, phone, linkedinUrl)
async function handleCreateCandidateWithContact(data) {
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
    nextStep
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

  const contactResponse = await authenticatedFetch(
    `${stored.instanceUrl}/services/data/v59.0/sobjects/Contact`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(contactBody)
    }
  );

  const contactResult = await contactResponse.json();

  if (!contactResponse.ok || !contactResult.success) {
    const errorMsg = contactResult.length
      ? contactResult.map((e) => e.message).join(", ")
      : contactResult.message || "Contact creation failed";
    throw new Error(errorMsg);
  }

  // Step 2: Create Candidate with LinkedIn URL
  const userInfo = await chrome.storage.local.get(["userId"]);
  if (!userInfo.userId) {
    throw new Error(
      "Unable to create candidate: User authentication incomplete. Please reconnect to Salesforce."
    );
  }

  // Determine Recruiter__c (User lookup) and RecruiterPicklist__c (picklist)
  const storedUser = await chrome.storage.local.get(["userName"]);
  const loggedInUserName = storedUser.userName || "";

  // Check if logged-in user is in the RecruiterPicklist values
  const recruiterPicklistNames = [
    "Andrew Moore",
    "Bradley Sofonia",
    "Brooke Ianni",
    "Elizabeth Kagele",
    "Kyu Lee",
    "Rachyll Tenny",
    "Susan Kim",
    "Tim Denton",
    "Van Hess"
  ];
  const isRecruiter = recruiterPicklistNames.some((name) =>
    loggedInUserName.toLowerCase().includes(name.toLowerCase())
  );

  let recruiterLookupId = userInfo.userId;
  let recruiterPicklistValue = loggedInUserName;

  if (!isRecruiter) {
    // Not a recruiter - set to Rachyll Tenny
    recruiterPicklistValue = "Rachyll Tenny";
    // Query Rachyll Tenny's User ID for the lookup field
    try {
      const rachyllResp = await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/query/?q=` +
          encodeURIComponent(
            "SELECT Id FROM User WHERE Name = 'Rachyll Tenny' LIMIT 1"
          )
      );
      if (rachyllResp.ok) {
        const rachyllResult = await rachyllResp.json();
        if (rachyllResult.totalSize > 0) {
          recruiterLookupId = rachyllResult.records[0].Id;
        }
      }
    } catch (e) {
      console.error(
        "[Background] Failed to look up Rachyll Tenny user ID:",
        e.message
      );
    }
  }

  // Determine Sales Manager - recruiters who are not sales managers get mapped to their SM
  let salesManagerPicklistValue = "House";
  let salesManagerLookupId = userInfo.userId;

  // Kyu Lee is a recruiter for Susan Kim-Chow
  const isKyuLee = loggedInUserName.toLowerCase().includes("kyu lee");
  if (isKyuLee) {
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
    RecruiterPicklist__c: recruiterPicklistValue,
    Sales_Manager__c: salesManagerPicklistValue,
    Sales_Manager_User_Lookup__c: salesManagerLookupId,
    RecordTypeId: recordTypeId,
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

  try {
    const candidateResponse = await authenticatedFetch(
      `${stored.instanceUrl}/services/data/v59.0/sobjects/Candidate__c`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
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
          RecruiterPicklist__c: "Rachyll Tenny",
          Sales_Manager__c: legacySalesManagerPicklist,
          Sales_Manager_User_Lookup__c: legacySalesManagerLookupId,
          RecordTypeId: legacyRecordTypeId,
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
// Batch Create Candidates (Search / Pipeline)
// ============================================

function sanitizeForSOQL(value) {
  if (!value) return "";
  return value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/[\r\n]/g, "")
    .substring(0, 500);
}

function isValidLinkedInUrl(url) {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname.endsWith("linkedin.com") &&
      (parsed.protocol === "https:" || parsed.protocol === "http:")
    );
  } catch {
    return false;
  }
}

let batchInProgress = false;

async function handleBatchCreateCandidates(candidates, sourceTabId) {
  if (!candidates || candidates.length === 0) {
    throw new Error("No candidates provided for batch import.");
  }
  if (candidates.length > 200) {
    throw new Error("Batch size exceeds maximum of 200 candidates.");
  }
  if (batchInProgress) {
    throw new Error("A batch import is already in progress. Please wait.");
  }
  batchInProgress = true;

  try {
    return await executeBatchCreate(candidates, sourceTabId);
  } finally {
    batchInProgress = false;
  }
}

async function executeBatchCreate(candidates, sourceTabId) {
  const stored = await chrome.storage.local.get([
    "instanceUrl",
    "userId",
    "userName"
  ]);

  if (!stored.instanceUrl || !stored.userId) {
    throw new Error("Not authenticated. Please connect to Salesforce first.");
  }

  const results = [];
  const total = candidates.length;

  // Resolve record type once for the entire batch
  const recordTypeId = await getCandidateRecordTypeId(stored.instanceUrl);

  // Resolve recruiter assignment once
  const loggedInUserName = stored.userName || "";
  const recruiterPicklistNames = [
    "Andrew Moore",
    "Bradley Sofonia",
    "Brooke Ianni",
    "Elizabeth Kagele",
    "Kyu Lee",
    "Rachyll Tenny",
    "Susan Kim",
    "Tim Denton",
    "Van Hess"
  ];
  const isRecruiter = recruiterPicklistNames.some((name) =>
    loggedInUserName.toLowerCase().includes(name.toLowerCase())
  );

  let recruiterLookupId = stored.userId;
  let recruiterPicklistValue = loggedInUserName;

  if (!isRecruiter) {
    recruiterPicklistValue = "Rachyll Tenny";
    try {
      const rachyllResp = await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/query/?q=` +
          encodeURIComponent(
            "SELECT Id FROM User WHERE Name = 'Rachyll Tenny' LIMIT 1"
          )
      );
      if (rachyllResp.ok) {
        const rachyllResult = await rachyllResp.json();
        if (rachyllResult.totalSize > 0) {
          recruiterLookupId = rachyllResult.records[0].Id;
        }
      }
    } catch (e) {
      console.error("[Background] Failed to look up Rachyll Tenny:", e.message);
    }
  }

  // Determine Sales Manager
  let salesManagerPicklistValue = "House";
  let salesManagerLookupId = stored.userId;
  if (loggedInUserName.toLowerCase().includes("kyu lee")) {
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
        "[Background] Failed to look up Susan Kim-Chow:",
        e.message
      );
    }
  }

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const candidateName = `${c.firstName} ${c.lastName}`.trim();

    try {
      // Step 1: Duplicate check via LinkedIn URL
      if (c.linkedinUrl && isValidLinkedInUrl(c.linkedinUrl)) {
        const safeUrl = sanitizeForSOQL(c.linkedinUrl);
        const dupQuery = encodeURIComponent(
          `SELECT Id, Name FROM Candidate__c WHERE Website__c = '${safeUrl}' LIMIT 1`
        );
        const dupResp = await authenticatedFetch(
          `${stored.instanceUrl}/services/data/v59.0/query/?q=${dupQuery}`
        );
        if (dupResp.ok) {
          const dupResult = await dupResp.json();
          if (dupResult.totalSize > 0) {
            results.push({
              name: candidateName,
              status: "duplicate",
              candidateId: dupResult.records[0].Id
            });
            sendProgressUpdate(
              sourceTabId,
              i + 1,
              total,
              candidateName,
              "duplicate"
            );
            await delay(200);
            continue;
          }
        }
      }

      // Step 2: Create Contact
      const contactBody = { FirstName: c.firstName, LastName: c.lastName };
      if (c.email) {
        contactBody.Email = c.email;
        contactBody.Personal_Email__c = c.email;
      }
      if (c.phone) {
        contactBody.Phone = c.phone;
      }

      const contactResp = await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/sobjects/Contact`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(contactBody)
        }
      );

      const contactResult = await contactResp.json();
      if (!contactResp.ok || !contactResult.success) {
        const errorMsg = contactResult.length
          ? contactResult.map((e) => e.message).join(", ")
          : contactResult.message || "Contact creation failed";
        results.push({ name: candidateName, status: "error", error: errorMsg });
        sendProgressUpdate(sourceTabId, i + 1, total, candidateName, "error");
        await delay(200);
        continue;
      }

      // Step 3: Create Candidate
      const candidateBody = {
        Name: candidateName,
        First_Name__c: c.firstName,
        Last_Name__c: c.lastName,
        Agency__c: "A157",
        Position__c: "Agent",
        Status__c: c.status || "Lead",
        Next_Step__c: "F/up to schedule AI",
        Type__c: "Candidate",
        Recruiter__c: recruiterLookupId,
        RecruiterPicklist__c: recruiterPicklistValue,
        Sales_Manager__c: salesManagerPicklistValue,
        Sales_Manager_User_Lookup__c: salesManagerLookupId,
        RecordTypeId: recordTypeId,
        Contact__c: contactResult.id
      };

      if (c.linkedinUrl) {
        candidateBody.Website__c = c.linkedinUrl;
      }

      const candidateResp = await authenticatedFetch(
        `${stored.instanceUrl}/services/data/v59.0/sobjects/Candidate__c`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(candidateBody)
        }
      );

      const candidateResult = await candidateResp.json();
      if (candidateResp.ok && candidateResult.success) {
        results.push({
          name: candidateName,
          status: "created",
          candidateId: candidateResult.id
        });
        sendProgressUpdate(sourceTabId, i + 1, total, candidateName, "created");
      } else {
        const errorMsg = candidateResult.length
          ? candidateResult.map((e) => e.message).join(", ")
          : candidateResult.message || "Candidate creation failed";
        // Clean up orphaned Contact
        try {
          await authenticatedFetch(
            `${stored.instanceUrl}/services/data/v59.0/sobjects/Contact/${contactResult.id}`,
            { method: "DELETE" }
          );
        } catch (cleanupError) {
          console.error("[Background] Failed to clean up orphaned contact");
        }
        results.push({ name: candidateName, status: "error", error: errorMsg });
        sendProgressUpdate(sourceTabId, i + 1, total, candidateName, "error");
      }
    } catch (error) {
      results.push({
        name: candidateName,
        status: "error",
        error: error.message
      });
      sendProgressUpdate(sourceTabId, i + 1, total, candidateName, "error");
    }

    // Throttle between candidates
    await delay(200);
  }

  return { success: true, results };
}

function sendProgressUpdate(tabId, current, total, name, status) {
  if (!tabId) return;
  try {
    chrome.tabs.sendMessage(tabId, {
      action: "batchProgress",
      current,
      total,
      name,
      status
    });
  } catch (e) {
    // Tab may have been closed
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
// Extension Installation
// ============================================

chrome.runtime.onInstalled.addListener(() => {
  console.log("LinkedIn to Salesforce extension installed");
});
