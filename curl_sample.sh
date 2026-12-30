#!/usr/bin/env bash
# Sample cURL invocation for Gemini API

API_KEY="${GEMINI_API_KEY:-$(node -e 'const fs=require("fs"); for(const p of [".dev.env.json","server/runtime-env.json"]){ try{ const k=JSON.parse(fs.readFileSync(p)).GEMINI_API_KEY; if(k){ console.log(k); process.exit(0); } }catch{} }')}"

curl "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent" \
  -H 'Content-Type: application/json' \
  -H "X-goog-api-key: ${API_KEY}" \
  -X POST \
  -d '{
    "contents": [
      {
        "parts": [
          {
            "text": "Explain how Fresnel lighthouse lenses work in a few words"
          }
        ]
      }
    ]
  }'