// Content script - runs on LinkedIn profile pages
// Extracts profile data from the page
// Supports both classic LinkedIn and new SDUI (Server-Driven UI) pages
// Wrapped in IIFE to prevent variable redeclaration errors

(function () {
  // Debug mode - set to false for production
  const DEBUG = true;

  // Debug logging helper
  function debugLog(message, ...args) {
    if (DEBUG) {
      console.log(message, ...args);
    }
  }

  // Guard against multiple injections (LinkedIn SPA can cause this)
  if (window.__linkedinToSalesforceLoaded) {
    debugLog("LinkedIn to Salesforce extension already loaded, skipping...");
    return;
  }
  window.__linkedinToSalesforceLoaded = true;

  debugLog("LinkedIn to Salesforce extension loaded on:", window.location.href);

  // Check if the extension context is still valid (survives extension updates/reloads)
  function isExtensionContextValid() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  // ============================================
  // SDUI DETECTION
  // ============================================

  function isSDUIPage() {
    return !!document.querySelector('[data-sdui-screen*="profile"]');
  }

  // ============================================
  // LINKEDIN RECRUITER DETECTION
  // ============================================

  function isLinkedInRecruiterPage() {
    const url = window.location.href;
    return url.includes("/talent/profile/") || url.includes("/talent/hire/");
  }

  // ============================================
  // LINKEDIN RECRUITER EXTRACTION STRATEGIES
  // ============================================

  function extractNameFromRecruiterPage() {
    debugLog("[Recruiter] Extracting name from LinkedIn Recruiter page");

    // Strategy 1: Look for h1 elements in the profile header
    const h1Elements = document.querySelectorAll("h1");
    for (const h1 of h1Elements) {
      const text = h1.textContent.trim();
      // Name is typically 2-4 words, starts with capital, no special keywords
      if (
        text &&
        text.length > 2 &&
        text.length < 80 &&
        /^[A-Z]/.test(text) &&
        !text.includes("Experience") &&
        !text.includes("Education") &&
        !text.includes("Skills") &&
        !text.includes("Project") &&
        !text.includes("Career") &&
        !text.includes("Recruiting")
      ) {
        const words = text.split(/\s+/);
        if (words.length >= 2 && words.length <= 5) {
          debugLog("[Recruiter] Found name in h1:", text);
          return text;
        }
      }
    }

    // Strategy 2: Check page title
    const titleName = extractNameFromTitle();
    if (titleName) {
      debugLog("[Recruiter] Found name in title:", titleName);
      return titleName;
    }

    // Strategy 3: Look for profile header sections
    const profileHeader = document.querySelector(
      '[class*="profile"][class*="header"], [class*="candidate"][class*="header"]'
    );
    if (profileHeader) {
      const nameElement = profileHeader.querySelector(
        'h1, h2, [class*="name"]'
      );
      if (nameElement) {
        const text = nameElement.textContent.trim();
        if (text && text.length > 2 && text.length < 80) {
          debugLog("[Recruiter] Found name in profile header:", text);
          return text;
        }
      }
    }

    debugLog("[Recruiter] Could not extract name");
    return null;
  }

  function extractHeadlineFromRecruiterPage() {
    debugLog("[Recruiter] Extracting headline from LinkedIn Recruiter page");

    // Look for headline patterns - typically near the name
    const selectors = [
      '[class*="headline"]',
      '[class*="title"]',
      "h2",
      "h3",
      '[class*="occupation"]',
      '[class*="position"]'
    ];

    for (const selector of selectors) {
      const elements = document.querySelectorAll(selector);
      for (const el of elements) {
        const text = el.textContent.trim();
        // Headline typically includes "at" or "@" and is under 200 chars
        if (
          text &&
          text.length > 10 &&
          text.length < 200 &&
          (text.includes(" at ") || text.includes(" @ ")) &&
          !text.includes("\n")
        ) {
          debugLog("[Recruiter] Found headline:", text);
          return text;
        }
      }
    }

    debugLog("[Recruiter] Could not extract headline");
    return "";
  }

  function extractLocationFromRecruiterPage() {
    debugLog("[Recruiter] Extracting location from LinkedIn Recruiter page");

    // Look for location indicators
    const locationPatterns = [/location/i, /area/i, /city/i, /region/i];

    // Check for location icons or labels
    const allElements = document.querySelectorAll("span, div, p");
    for (const el of allElements) {
      const text = el.textContent.trim();
      const prevText = el.previousElementSibling?.textContent?.trim() || "";

      // Check if previous sibling has "location" keyword
      if (locationPatterns.some((pattern) => pattern.test(prevText))) {
        if (
          text &&
          text.length > 2 &&
          text.length < 100 &&
          !text.includes("\n")
        ) {
          debugLog("[Recruiter] Found location:", text);
          return text;
        }
      }

      // Check for typical location format (City, State or City, Country)
      if (text && /^[A-Z][a-z]+,\s*[A-Z]/.test(text) && text.length < 100) {
        debugLog("[Recruiter] Found location (format match):", text);
        return text;
      }
    }

    debugLog("[Recruiter] Could not extract location");
    return "";
  }

  function extractContactInfoFromRecruiterPage() {
    debugLog(
      "[Recruiter] Extracting contact info from LinkedIn Recruiter page"
    );

    const result = {
      email: "",
      phone: ""
    };

    // Email extraction
    const emailLinks = document.querySelectorAll('a[href^="mailto:"]');
    for (const link of emailLinks) {
      const href = link.getAttribute("href");
      if (href) {
        const email = href.replace("mailto:", "").split("?")[0].trim();
        if (
          email &&
          email.includes("@") &&
          !email.toLowerCase().includes("linkedin")
        ) {
          result.email = email;
          debugLog("[Recruiter] Found email:", result.email);
          break;
        }
      }
    }

    // Phone extraction
    const phoneLinks = document.querySelectorAll('a[href^="tel:"]');
    for (const link of phoneLinks) {
      const href = link.getAttribute("href");
      if (href) {
        result.phone = href.replace("tel:", "").trim();
        debugLog("[Recruiter] Found phone:", result.phone);
        break;
      }
    }

    // Fallback: search page text for contact info
    if (!result.email || !result.phone) {
      const pageText = document.body.innerText || "";

      if (!result.email) {
        const emailMatch = pageText.match(
          /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/
        );
        if (emailMatch && !emailMatch[0].toLowerCase().includes("linkedin")) {
          result.email = emailMatch[0];
          debugLog("[Recruiter] Found email in text:", result.email);
        }
      }

      if (!result.phone) {
        const phoneMatch = pageText.match(
          /\(?(\d{3})\)?[-.\s]?(\d{3})[-.\s]?(\d{4})/
        );
        if (
          phoneMatch &&
          !phoneMatch[0].startsWith("800") &&
          !phoneMatch[0].startsWith("(800")
        ) {
          result.phone = phoneMatch[0].trim();
          debugLog("[Recruiter] Found phone in text:", result.phone);
        }
      }
    }

    return result;
  }

  // ============================================
  // NAME EXTRACTION STRATEGIES
  // ============================================

  // Strategy 1: Extract name from page <title> tag
  // Format: "FirstName LastName | LinkedIn" or "(N) FirstName LastName | LinkedIn"
  function extractNameFromTitle() {
    const title = document.title || "";
    debugLog("Title tag:", title);

    if (!title || !title.includes("LinkedIn")) {
      return null;
    }

    // Remove notification count prefix like "(3) "
    let cleanTitle = title.replace(/^\(\d+\)\s*/, "");

    // Extract name before " | LinkedIn" or " - LinkedIn"
    const separators = [" | LinkedIn", " - LinkedIn", " \u2013 LinkedIn"];
    for (const sep of separators) {
      const idx = cleanTitle.indexOf(sep);
      if (idx > 0) {
        const name = cleanTitle.substring(0, idx).trim();
        if (name && name.length > 1 && name.length < 80) {
          debugLog("Extracted name from title:", name);
          return name;
        }
      }
    }

    return null;
  }

  // Strategy 2: Classic LinkedIn - h1 selectors
  function extractNameFromH1() {
    const nameSelectors = [
      "h1.text-heading-xlarge",
      "h1.inline.t-24.v-align-middle.break-words",
      ".ph5.pb5 h1",
      ".pv-text-details__left-panel h1",
      "div[data-generated-suggestion-target] h1",
      ".mt2.relative h1",
      "h1"
    ];

    for (const selector of nameSelectors) {
      debugLog(`Trying h1 selector: ${selector}`);
      const el = document.querySelector(selector);
      if (el && el.textContent.trim()) {
        debugLog(`Found name with h1 selector: ${selector}`);
        return el.textContent.trim();
      }
    }

    // Fallback: search all h1 elements
    const h1Elements = document.querySelectorAll("h1");
    debugLog("Found h1 elements:", h1Elements.length);
    for (const h1 of h1Elements) {
      const text = h1.textContent.trim();
      if (
        text &&
        !text.includes("Experience") &&
        !text.includes("Education") &&
        !text.includes("About") &&
        !text.includes("Activity") &&
        text.length > 2 &&
        text.length < 60
      ) {
        debugLog("Using h1 as name:", text);
        return text;
      }
    }

    return null;
  }

  // Strategy 3: SDUI - aria-label on profile elements
  function extractNameFromAriaLabel() {
    // Look for aria-label within the main SDUI profile area
    const mainProfile = document.querySelector(
      '[data-sdui-screen*="profile"], [role="main"]'
    );
    const searchRoot = mainProfile || document;

    // Look for elements with aria-label that could be the person's name
    // On SDUI pages, the profile name is in a div with aria-label="Name"
    const candidates = searchRoot.querySelectorAll("[aria-label]");
    debugLog("Found elements with aria-label:", candidates.length);

    // Get the name from the URL as a reference to validate candidates
    const urlName = extractNameFromUrl();

    for (const el of candidates) {
      const label = el.getAttribute("aria-label");
      if (!label || label.length < 3 || label.length > 80) continue;

      // Skip common non-name aria-labels
      const skipPatterns = [
        "search",
        "menu",
        "navigation",
        "close",
        "dismiss",
        "profile",
        "linkedin",
        "button",
        "link",
        "tab",
        "dialog",
        "modal",
        "filter",
        "sort",
        "more",
        "edit",
        "save",
        "send",
        "messaging",
        "notification",
        "home",
        "network",
        "jobs",
        "experience",
        "education",
        "skills",
        "endorsements",
        "recommendations",
        "contact info",
        "about",
        "activity",
        "show more",
        "show less",
        "see all",
        "connect",
        "follow",
        "message",
        "pending",
        "open to",
        "hiring"
      ];

      const lowerLabel = label.toLowerCase();
      if (
        skipPatterns.some(
          (p) => lowerLabel === p || lowerLabel.startsWith(p + " ")
        )
      ) {
        continue;
      }

      // Check if it looks like a name (2-4 words, starts with capital)
      const words = label.split(/\s+/).filter((w) => w.length > 0);
      if (words.length >= 2 && words.length <= 5 && /^[A-Z]/.test(words[0])) {
        // If we have URL reference, validate against it
        if (urlName) {
          const urlParts = urlName.toLowerCase().split(/[-_]+/);
          const labelLower = label.toLowerCase();
          const matchCount = urlParts.filter((p) =>
            labelLower.includes(p)
          ).length;
          if (matchCount >= 1) {
            debugLog("Found name via aria-label (URL-validated):", label);
            return label;
          }
        } else {
          // No URL reference, use heuristics
          // The name element is typically near the top of the main content
          const rect = el.getBoundingClientRect();
          if (rect.top < 500 && rect.top > 0) {
            debugLog("Found name via aria-label (position-validated):", label);
            return label;
          }
        }
      }
    }

    return null;
  }

  // Strategy 4: Extract name parts from the URL slug
  function extractNameFromUrl() {
    const url = window.location.href;
    const match = url.match(/linkedin\.com\/in\/([^/?#]+)/);
    if (match) {
      return match[1]; // e.g., "rachyll-tenny" or "patrick-baker-30b3062a"
    }
    return null;
  }

  // Strategy 5: Use URL slug as last resort for name
  function extractNameFromUrlSlug() {
    const slug = extractNameFromUrl();
    if (!slug) return null;

    // Remove trailing hash/ID suffixes (e.g., "patrick-baker-30b3062a")
    const parts = slug.split("-");
    // Filter out parts that look like hex IDs (8+ hex chars)
    const nameParts = parts.filter((p) => !/^[0-9a-f]{6,}$/i.test(p));

    if (nameParts.length >= 2) {
      const name = nameParts
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase())
        .join(" ");
      debugLog("Extracted name from URL slug:", name);
      return name;
    }

    return null;
  }

  // ============================================
  // HEADLINE / LOCATION EXTRACTION
  // ============================================

  function extractHeadlineClassic() {
    const el =
      document.querySelector(".text-body-medium.break-words") ||
      document.querySelector("div.text-body-medium");
    return el ? el.textContent.trim() : "";
  }

  function extractHeadlineSDUI() {
    // On SDUI pages, try to find headline from page text
    // Headline is typically the text right after the name
    const mainEl = document.querySelector(
      '[data-sdui-screen*="profile"], [role="main"]'
    );
    if (!mainEl) return "";

    // Try finding elements that look like a headline by content analysis
    // Headline typically contains job title, "at", company name
    const allText = mainEl.querySelectorAll("span, div, p");
    for (const el of allText) {
      const text = el.textContent.trim();
      if (
        text &&
        text.length > 10 &&
        text.length < 200 &&
        (text.includes(" at ") || text.includes(" @ ")) &&
        !text.includes("\n") &&
        el.children.length === 0
      ) {
        debugLog("Found SDUI headline candidate:", text);
        return text;
      }
    }

    return "";
  }

  function extractLocationClassic() {
    const el =
      document.querySelector(
        ".text-body-small.inline.t-black--light.break-words"
      ) || document.querySelector("span.text-body-small.inline");
    return el ? el.textContent.trim() : "";
  }

  // ============================================
  // CREDENTIAL CLEANING
  // ============================================

  function cleanName(fullName) {
    if (!fullName) return fullName;

    // Remove designations/credentials after comma
    if (fullName.includes(",")) {
      fullName = fullName.split(",")[0].trim();
    }

    // Remove common credentials that might be space-separated
    fullName = fullName
      .replace(
        /\s+(MBA|PhD|CPA|CFP|AIF|CFA|ChFC|CLU|CRPC|JD|MD|Esq|RIA|CFP\u00ae|AIF\u00ae|CFA\u00ae|ChFC\u00ae|CLU\u00ae|CRPC\u00ae)(\s|$)/gi,
        " "
      )
      .trim();

    return fullName;
  }

  // ============================================
  // MAIN EXTRACTION FUNCTION
  // ============================================

  async function extractProfileData() {
    debugLog("Extracting profile data...");
    debugLog("Current URL:", window.location.href);

    // Wait for React/SDUI to finish rendering
    debugLog("Waiting for page to settle...");
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const sduiDetected = isSDUIPage();
    const recruiterDetected = isLinkedInRecruiterPage();
    debugLog("SDUI page detected:", sduiDetected);
    debugLog("LinkedIn Recruiter page detected:", recruiterDetected);

    const data = {
      firstName: "",
      lastName: "",
      email: "",
      phone: "",
      birthday: "",
      headline: "",
      company: "",
      location: "",
      profileUrl: window.location.href.split("?")[0]
    };

    try {
      // ---- LINKEDIN RECRUITER PAGE ----
      if (recruiterDetected) {
        debugLog("=== USING LINKEDIN RECRUITER EXTRACTION ===");

        // Extract name
        const rawName = extractNameFromRecruiterPage();
        if (rawName) {
          const cleanedName = cleanName(rawName);
          debugLog("[Recruiter] Cleaned name:", cleanedName);

          const nameParts = cleanedName.split(" ").filter((p) => p.length > 0);
          if (nameParts.length >= 2) {
            data.firstName = nameParts[0];
            data.lastName = nameParts.slice(1).join(" ");
          } else if (nameParts.length === 1) {
            data.firstName = nameParts[0];
          }
        }

        // Extract headline
        data.headline = extractHeadlineFromRecruiterPage();

        // Extract location
        data.location = extractLocationFromRecruiterPage();

        // Extract contact info
        const contactInfo = extractContactInfoFromRecruiterPage();
        data.email = contactInfo.email;
        data.phone = contactInfo.phone;

        debugLog("=== RECRUITER EXTRACTION COMPLETE ===");
        debugLog("First Name:", data.firstName || "(empty)");
        debugLog("Last Name:", data.lastName || "(empty)");
        debugLog("Email:", data.email || "(empty)");
        debugLog("Phone:", data.phone || "(empty)");
        debugLog("Headline:", data.headline || "(empty)");
        debugLog("Location:", data.location || "(empty)");
        debugLog("Profile URL:", data.profileUrl);
        debugLog("======================================");

        return data;
      }

      // ---- REGULAR LINKEDIN PAGE ----
      debugLog("=== USING REGULAR LINKEDIN EXTRACTION ===");

      // ---- NAME EXTRACTION ----
      // Try strategies in order of reliability
      let rawName = null;

      // Strategy 1: Title tag (works on both classic and SDUI)
      rawName = extractNameFromTitle();

      // Strategy 2: Classic h1 selectors (only works on classic pages)
      if (!rawName) {
        rawName = extractNameFromH1();
      }

      // Strategy 3: aria-label (primary for SDUI pages)
      if (!rawName) {
        rawName = extractNameFromAriaLabel();
      }

      // Strategy 4: URL slug as last resort
      if (!rawName) {
        rawName = extractNameFromUrlSlug();
        if (rawName) {
          debugLog("WARNING: Using URL slug for name - may be inaccurate");
        }
      }

      if (rawName) {
        debugLog("Found raw name:", rawName);
        const cleanedName = cleanName(rawName);
        debugLog("Cleaned name:", cleanedName);

        const nameParts = cleanedName.split(" ").filter((p) => p.length > 0);
        if (nameParts.length >= 2) {
          data.firstName = nameParts[0];
          data.lastName = nameParts.slice(1).join(" ");
        } else if (nameParts.length === 1) {
          data.firstName = nameParts[0];
        }
      } else {
        debugLog("WARNING: Could not extract name from any strategy");
      }

      // ---- HEADLINE EXTRACTION ----
      if (sduiDetected) {
        data.headline = extractHeadlineSDUI();
      } else {
        data.headline = extractHeadlineClassic();
      }

      if (data.headline) {
        debugLog("Found headline:", data.headline);
      }

      // ---- LOCATION EXTRACTION ----
      if (!sduiDetected) {
        data.location = extractLocationClassic();
        if (data.location) {
          debugLog("Found location:", data.location);
        }
      }

      // ---- EMAIL EXTRACTION ----
      const emailLinks = document.querySelectorAll('a[href^="mailto:"]');
      for (const link of emailLinks) {
        const href = link.getAttribute("href");
        if (href) {
          const email = href.replace("mailto:", "").split("?")[0].trim();
          if (
            email &&
            email.includes("@") &&
            !email.toLowerCase().includes("linkedin")
          ) {
            data.email = email;
            debugLog("Found email:", data.email);
            break;
          }
        }
      }

      // ---- PHONE EXTRACTION ----
      const phoneLinks = document.querySelectorAll('a[href^="tel:"]');
      for (const link of phoneLinks) {
        const href = link.getAttribute("href");
        if (href) {
          data.phone = href.replace("tel:", "").trim();
          debugLog("Found phone from tel link:", data.phone);
          break;
        }
      }

      // Get page text for fallback searches
      const pageText = document.body.innerText || "";

      // Fallback: look for phone in modal area
      if (!data.phone) {
        const modal = document.querySelector('.artdeco-modal, [role="dialog"]');
        if (modal) {
          const modalText = modal.innerText || "";
          const phoneIdx = modalText.toLowerCase().indexOf("phone");
          if (phoneIdx !== -1) {
            const nearbyText = modalText.substring(phoneIdx, phoneIdx + 50);
            const phoneMatch = nearbyText.match(
              /\(?(\d{3})\)?[-.\s]?(\d{3})[-.\s]?(\d{4})/
            );
            if (phoneMatch) {
              data.phone = phoneMatch[0].trim();
              debugLog("Found phone from modal:", data.phone);
            }
          }
        }

        // Try page text near "Phone" label (but NOT 800 numbers)
        if (!data.phone) {
          const phoneIdx = pageText.toLowerCase().indexOf("phone");
          if (phoneIdx !== -1) {
            const nearbyText = pageText.substring(phoneIdx, phoneIdx + 50);
            const phoneMatch = nearbyText.match(
              /\(?(\d{3})\)?[-.\s]?(\d{3})[-.\s]?(\d{4})/
            );
            if (
              phoneMatch &&
              !phoneMatch[0].startsWith("800") &&
              !phoneMatch[0].startsWith("(800")
            ) {
              data.phone = phoneMatch[0].trim();
              debugLog("Found phone from text:", data.phone);
            }
          }
        }
      }

      // ---- BIRTHDAY EXTRACTION ----
      const birthdayIdx = pageText.toLowerCase().indexOf("birthday");
      if (birthdayIdx !== -1) {
        const nearbyText = pageText.substring(birthdayIdx, birthdayIdx + 50);
        const months = [
          "January",
          "February",
          "March",
          "April",
          "May",
          "June",
          "July",
          "August",
          "September",
          "October",
          "November",
          "December"
        ];
        for (const month of months) {
          const pattern = new RegExp(`(${month})\\s+(\\d{1,2})`, "i");
          const match = nearbyText.match(pattern);
          if (match) {
            data.birthday = match[0];
            debugLog("Found birthday:", data.birthday);
            break;
          }
        }
      }

      debugLog("=== EXTRACTION COMPLETE ===");
      debugLog("SDUI mode:", sduiDetected);
      debugLog("First Name:", data.firstName || "(empty)");
      debugLog("Last Name:", data.lastName || "(empty)");
      debugLog("Email:", data.email || "(empty)");
      debugLog("Phone:", data.phone || "(empty)");
      debugLog("Birthday:", data.birthday || "(empty)");
      debugLog("Headline:", data.headline || "(empty)");
      debugLog("Profile URL:", data.profileUrl);
      debugLog("========================");
    } catch (e) {
      console.error("Error extracting profile data:", e);
      console.error("Stack trace:", e.stack);
    }

    return data;
  }

  // ============================================
  // MESSAGE LISTENER
  // ============================================

  if (isExtensionContextValid()) {
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      if (!isExtensionContextValid()) {
        debugLog("[Message] Extension context invalidated, ignoring message");
        return;
      }
      if (request.action === "getProfileData") {
        extractProfileData().then((data) => {
          sendResponse(data);
        });
        return true; // Keep message channel open for async response
      }
      return true;
    });
  }

  // ============================================
  // INMAIL TEMPLATES
  // ============================================

  const INMAIL_TEMPLATES = {
    outreach: {
      label: "Initial Outreach",
      body: "Hi {{firstName}},\n\nI came across your profile and was impressed by your background. We're looking for talented professionals to join our team at Capstone Partners Financial & Insurance, LLC as financial advisors.\n\nWould you be open to a brief conversation about the opportunity?\n\nBest regards,\n{{senderName}}"
    },
    followup: {
      label: "Follow-Up",
      body: "Hi {{firstName}},\n\nI wanted to follow up on my earlier message. We have some exciting openings at Capstone Partners Financial & Insurance, LLC that I think could be a great fit for your experience.\n\nI'd love to schedule a quick call to discuss. Would you have time this week?\n\nBest regards,\n{{senderName}}"
    },
    interview: {
      label: "Interview Scheduling",
      body: "Hi {{firstName}},\n\nThank you for your interest in the opportunity at Capstone Partners Financial & Insurance, LLC! I'd like to schedule a brief introductory conversation.\n\nWould any of the following times work for you this week?\n\nLooking forward to connecting!\n\nBest regards,\n{{senderName}}"
    }
  };

  // ============================================
  // DRAFT INMAIL FUNCTIONALITY
  // ============================================

  function findLinkedInMessageButton() {
    // Strategy 1: aria-label (most reliable across page types)
    const ariaBtn = document.querySelector('button[aria-label*="Message"]');
    if (ariaBtn) {
      debugLog("[InMail] Found message button via aria-label");
      return ariaBtn;
    }

    // Strategy 2: data-control-name
    const ctrlBtn = document.querySelector(
      'button[data-control-name*="message"]'
    );
    if (ctrlBtn) {
      debugLog("[InMail] Found message button via data-control-name");
      return ctrlBtn;
    }

    // Strategy 3: Scan buttons for text content "Message"
    const allButtons = document.querySelectorAll("button");
    for (const btn of allButtons) {
      const text = btn.textContent.trim();
      if (text === "Message" || text === "InMail") {
        debugLog("[InMail] Found message button via text content:", text);
        return btn;
      }
    }

    debugLog("[InMail] Could not find LinkedIn message button");
    return null;
  }

  function waitForComposeWindow(timeoutMs) {
    return new Promise((resolve) => {
      // Check if already open
      const existing = document.querySelector(
        '.msg-form__contenteditable, div[role="textbox"][aria-label*="message"], div[role="textbox"][aria-label*="Write"], [contenteditable="true"]'
      );
      if (existing) {
        debugLog("[InMail] Compose window already open");
        resolve(existing);
        return;
      }

      const timer = setTimeout(() => {
        obs.disconnect();
        debugLog("[InMail] Compose window timeout after", timeoutMs, "ms");
        resolve(null);
      }, timeoutMs);

      const obs = new MutationObserver(() => {
        const el = document.querySelector(
          '.msg-form__contenteditable, div[role="textbox"][aria-label*="message"], div[role="textbox"][aria-label*="Write"], [contenteditable="true"]'
        );
        if (el) {
          clearTimeout(timer);
          obs.disconnect();
          debugLog("[InMail] Compose window detected");
          resolve(el);
        }
      });

      obs.observe(document.body, { childList: true, subtree: true });
    });
  }

  function insertTextIntoCompose(element, text) {
    // Focus the element first
    element.focus();

    // Strategy 1: execCommand (works with React-controlled inputs)
    const success = document.execCommand("insertText", false, text);
    if (success) {
      debugLog("[InMail] Text inserted via execCommand");
      return true;
    }

    // Strategy 2: InputEvent dispatch
    try {
      const inputEvent = new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: text
      });
      element.dispatchEvent(inputEvent);
      debugLog("[InMail] Text inserted via InputEvent");
      return true;
    } catch (e) {
      debugLog("[InMail] InputEvent failed:", e.message);
    }

    // Strategy 3: Safe DOM manipulation (last resort, may not trigger React state)
    element.innerHTML = "";
    const lines = text.split("\n");
    lines.forEach((line, idx) => {
      element.appendChild(document.createTextNode(line));
      if (idx < lines.length - 1) {
        element.appendChild(document.createElement("br"));
      }
    });
    element.dispatchEvent(new Event("input", { bubbles: true }));
    debugLog("[InMail] Text inserted via DOM nodes fallback");
    return true;
  }

  async function handleDraftInMail(templateKey) {
    debugLog("[InMail] Drafting InMail with template:", templateKey);

    const template = INMAIL_TEMPLATES[templateKey];
    if (!template) {
      debugLog("[InMail] Unknown template key:", templateKey);
      return;
    }

    // Extract first name for template
    let firstName = "there";
    const rawName = isLinkedInRecruiterPage()
      ? extractNameFromRecruiterPage()
      : extractNameFromTitle() ||
        extractNameFromH1() ||
        extractNameFromAriaLabel();

    if (rawName) {
      const cleaned = cleanName(rawName);
      const parts = cleaned.split(" ").filter((p) => p.length > 0);
      if (parts.length >= 1) {
        firstName = parts[0];
      }
    }

    // Get logged-in user's name from storage
    let senderName = "";
    try {
      const stored = await new Promise((resolve) =>
        chrome.storage.local.get(["userName"], resolve)
      );
      senderName = stored.userName || "";
    } catch (e) {
      debugLog("[InMail] Could not retrieve userName:", e.message);
    }

    const messageText = template.body
      .replace(/\{\{firstName\}\}/g, firstName)
      .replace(/\{\{senderName\}\}/g, senderName);
    debugLog(
      "[InMail] Template text prepared for:",
      firstName,
      "from:",
      senderName
    );

    // Close template dropdown
    const dropdown = document.getElementById("sf-inmail-dropdown");
    if (dropdown) {
      dropdown.style.display = "none";
    }

    // Find and click LinkedIn's Message button
    const msgBtn = findLinkedInMessageButton();
    if (!msgBtn) {
      alert(
        "Could not find LinkedIn's Message button on this page. Try scrolling up to the profile header."
      );
      return;
    }

    msgBtn.click();
    debugLog(
      "[InMail] Clicked LinkedIn Message button, waiting for compose..."
    );

    // Wait for compose window to appear
    const composeEl = await waitForComposeWindow(5000);
    if (!composeEl) {
      alert(
        "LinkedIn message compose window did not open. Please try clicking the Message button manually."
      );
      return;
    }

    // Small delay for the compose to fully initialize
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Insert template text
    insertTextIntoCompose(composeEl, messageText);
    debugLog("[InMail] Template inserted successfully");
  }

  function showTemplateDropdown(anchorBtn) {
    let dropdown = document.getElementById("sf-inmail-dropdown");

    if (dropdown) {
      const isVisible = dropdown.style.display !== "none";
      dropdown.style.display = isVisible ? "none" : "block";
      if (!isVisible) {
        positionDropdown(dropdown, anchorBtn);
      }
      return;
    }

    // Create dropdown
    dropdown = document.createElement("div");
    dropdown.id = "sf-inmail-dropdown";

    for (const [key, tmpl] of Object.entries(INMAIL_TEMPLATES)) {
      const item = document.createElement("div");
      item.className = "sf-inmail-dropdown-item";
      item.textContent = tmpl.label;
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        handleDraftInMail(key);
      });
      dropdown.appendChild(item);
    }

    document.body.appendChild(dropdown);
    positionDropdown(dropdown, anchorBtn);

    // Close on outside click
    setTimeout(() => {
      document.addEventListener("click", function closeDropdown(e) {
        if (!dropdown.contains(e.target) && e.target.id !== "sf-inmail-btn") {
          dropdown.style.display = "none";
          document.removeEventListener("click", closeDropdown);
        }
      });
    }, 0);
  }

  function positionDropdown(dropdown, anchorBtn) {
    const rect = anchorBtn.getBoundingClientRect();
    dropdown.style.position = "fixed";
    dropdown.style.top = rect.bottom + 4 + "px";
    dropdown.style.left = rect.left + "px";
    dropdown.style.display = "block";
  }

  // ============================================
  // SAVE BUTTON
  // ============================================

  function addSaveButton() {
    if (document.getElementById("sf-save-btn")) {
      debugLog("[Button] Button already exists, skipping");
      return;
    }

    const sduiDetected = isSDUIPage();
    const recruiterDetected = isLinkedInRecruiterPage();

    // Find the action buttons area - try multiple selectors
    let actionsArea = null;

    if (recruiterDetected) {
      // LinkedIn Recruiter pages - look for profile header or main content area
      actionsArea =
        document.querySelector('[class*="profile"][class*="header"]') ||
        document.querySelector('[class*="candidate"][class*="header"]') ||
        document.querySelector("main header") ||
        document.querySelector('[role="main"]') ||
        document.querySelector("main");

      debugLog("[Button] Recruiter page - Actions area found:", !!actionsArea);
    } else if (!sduiDetected) {
      // Classic LinkedIn selectors
      actionsArea =
        document.querySelector(".pv-top-card-v2-ctas") ||
        document.querySelector(".pvs-profile-actions") ||
        document.querySelector(".ph5.pb5") ||
        document.querySelector(".artdeco-card__actions") ||
        document.querySelector('div[data-view-name="profile-actions"]');

      if (!actionsArea) {
        actionsArea =
          document.querySelector(".pv-top-card") ||
          document.querySelector("section.artdeco-card");
      }
    } else {
      // SDUI pages - try role-based selectors
      actionsArea =
        document.querySelector('[role="main"] section') ||
        document.querySelector('[data-sdui-screen*="profile"] section');
    }

    const pageType = recruiterDetected
      ? "Recruiter"
      : sduiDetected
        ? "SDUI"
        : "Classic";
    debugLog("[Button] Actions area found:", !!actionsArea, `(${pageType})`);

    // Create the button with shared click handler
    function createButton(isFloating) {
      const btn = document.createElement("button");
      btn.id = "sf-save-btn";
      btn.innerHTML = "\u2601\ufe0f Save to Salesforce";

      if (isFloating) {
        btn.style.cssText = `
          position: fixed;
          top: 100px;
          right: 20px;
          z-index: 9999;
          background: linear-gradient(135deg, #0176d3 0%, #014486 100%);
          color: white;
          border: none;
          padding: 12px 20px;
          border-radius: 24px;
          font-size: 14px;
          font-weight: 600;
          cursor: pointer;
          box-shadow: 0 4px 12px rgba(1, 118, 211, 0.3);
          transition: all 0.2s;
        `;
        btn.addEventListener("mouseenter", () => {
          btn.style.transform = "translateY(-2px) scale(1.05)";
          btn.style.boxShadow = "0 6px 16px rgba(1, 118, 211, 0.4)";
        });
        btn.addEventListener("mouseleave", () => {
          btn.style.transform = "translateY(0) scale(1)";
          btn.style.boxShadow = "0 4px 12px rgba(1, 118, 211, 0.3)";
        });
      } else {
        btn.style.cssText = `
          background: linear-gradient(135deg, #0176d3 0%, #014486 100%);
          color: white;
          border: none;
          padding: 8px 16px;
          border-radius: 24px;
          font-size: 14px;
          font-weight: 600;
          cursor: pointer;
          margin-left: 8px;
          transition: all 0.2s;
        `;
        btn.addEventListener("mouseenter", () => {
          btn.style.transform = "translateY(-2px)";
          btn.style.boxShadow = "0 4px 12px rgba(1, 118, 211, 0.3)";
        });
        btn.addEventListener("mouseleave", () => {
          btn.style.transform = "translateY(0)";
          btn.style.boxShadow = "none";
        });
      }

      btn.addEventListener("click", handleSaveClick);
      return btn;
    }

    if (actionsArea) {
      actionsArea.appendChild(createButton(false));
      debugLog("[Button] Button added to actions area");
    } else {
      debugLog("[Button] No actions area found, creating floating button");
      document.body.appendChild(createButton(true));
      debugLog("[Button] Floating button added to body");
    }

    // Add Draft InMail button
    addDraftInMailButton();
  }

  function addDraftInMailButton() {
    if (document.getElementById("sf-inmail-btn")) {
      debugLog("[InMail] Button already exists, skipping");
      return;
    }

    const saveBtn = document.getElementById("sf-save-btn");
    if (!saveBtn) {
      debugLog("[InMail] Save button not found, cannot place InMail button");
      return;
    }

    const btn = document.createElement("button");
    btn.id = "sf-inmail-btn";
    btn.innerHTML = "\u2709\ufe0f Draft InMail";

    const isFloating = saveBtn.style.position === "fixed";

    if (isFloating) {
      btn.style.cssText = `
        position: fixed;
        top: 155px;
        right: 20px;
        z-index: 9999;
        background: linear-gradient(135deg, #0d9488 0%, #065f56 100%);
        color: white;
        border: none;
        padding: 12px 20px;
        border-radius: 24px;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 4px 12px rgba(13, 148, 136, 0.3);
        transition: all 0.2s;
      `;
    } else {
      btn.style.cssText = `
        background: linear-gradient(135deg, #0d9488 0%, #065f56 100%);
        color: white;
        border: none;
        padding: 8px 16px;
        border-radius: 24px;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        margin-left: 8px;
        transition: all 0.2s;
      `;
    }

    btn.addEventListener("mouseenter", () => {
      btn.style.transform = "translateY(-2px)";
      btn.style.boxShadow = "0 6px 16px rgba(13, 148, 136, 0.4)";
    });
    btn.addEventListener("mouseleave", () => {
      btn.style.transform = "translateY(0)";
      btn.style.boxShadow = isFloating
        ? "0 4px 12px rgba(13, 148, 136, 0.3)"
        : "none";
    });

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      showTemplateDropdown(btn);
    });

    if (isFloating) {
      document.body.appendChild(btn);
    } else {
      saveBtn.parentElement.appendChild(btn);
    }

    debugLog("[InMail] Draft InMail button added");
  }

  async function handleSaveClick() {
    debugLog("[Content] Save to Salesforce button clicked");

    // Try to open the Contact Info modal to get email/phone/birthday
    const contactInfoLink =
      document.querySelector('a[href*="/overlay/contact-info"]') ||
      document.querySelector("#top-card-text-details-contact-info") ||
      document.querySelector('a[data-control-name="contact_see_more"]');

    debugLog("[Content] Contact info link found:", !!contactInfoLink);

    if (contactInfoLink) {
      contactInfoLink.click();
      debugLog("[Content] Clicked contact info link, waiting for modal...");
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }

    // Extract data (modal should be open if link was found)
    const data = await extractProfileData();
    debugLog("[Content] Extracted profile data:", data);

    // Close the modal if we opened it
    const closeBtn =
      document.querySelector('button[aria-label="Dismiss"]') ||
      document.querySelector(".artdeco-modal__dismiss");
    if (closeBtn) {
      closeBtn.click();
      debugLog("[Content] Closed contact info modal");
    }

    // Send data to background to open popup
    debugLog("[Content] Sending openPopup message to background");
    if (!isExtensionContextValid()) {
      debugLog(
        "[Content] Extension context invalidated - please refresh the page"
      );
      alert(
        "The LinkedIn to Salesforce extension was updated. Please refresh this page to continue."
      );
      return;
    }
    try {
      chrome.runtime.sendMessage({
        action: "openPopup",
        profileData: data
      });
    } catch (e) {
      debugLog("[Content] Failed to send message:", e.message);
      alert(
        "The LinkedIn to Salesforce extension was updated. Please refresh this page to continue."
      );
    }
  }

  // ============================================
  // INITIALIZATION
  // ============================================

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", addSaveButton);
  } else {
    addSaveButton();
  }

  // Also run when LinkedIn navigates (it's a SPA)
  const observer = new MutationObserver(() => {
    const url = window.location.href;
    if (
      url.includes("/in/") ||
      url.includes("/talent/profile/") ||
      url.includes("/talent/hire/")
    ) {
      setTimeout(addSaveButton, 1000);
    }
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
})();
