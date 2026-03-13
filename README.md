# Recruiter Portal - LinkedIn to Salesforce Extension

Browser extension for importing LinkedIn Recruiter profiles and pipelines directly into the Recruiter Portal Salesforce org as Candidate records.

## Variants

| Folder | Browser | Notes |
|--------|---------|-------|
| `edge/` | Microsoft Edge | Primary variant. Sideloaded via developer mode. |
| `chrome/` | Google Chrome | Chrome Web Store variant. |

## Features

- Import individual LinkedIn profiles as Salesforce Candidates
- Bulk import pipeline candidates with stage → status mapping
- Bulk capture from LinkedIn Recruiter search results
- OAuth 2.0 PKCE authentication to Salesforce
- Duplicate detection by LinkedIn URL
- Auto-assigns Recruiter and Sales Manager fields

## Installing (Edge - Developer Mode)

1. Go to `edge://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select the `edge/` folder

## Installing (Chrome - Developer Mode)

1. Go to `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select the `chrome/` folder

## Version

Current: **v2.7.0**

## Related

- Salesforce org metadata: [RecruiterPortalProject](https://github.com/pbmax4423capstone/RecruiterPortalProject)
