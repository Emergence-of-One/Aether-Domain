import os
from dotenv import load_dotenv
from google.oauth2 import service_account
from googleapiclient.discovery import build
from supabase import create_client
from google import genai

load_dotenv()

# 1. AUTHENTICATION (Runs offline; never expose these in index.html)
creds = service_account.Credentials.from_service_account_file(
    os.getenv("GOOGLE_SERVICE_ACCOUNT_FILE", "service_account.json"),
    scopes=["https://www.googleapis.com/auth/drive.readonly"],
)
drive = build("drive", "v3", credentials=creds)
supabase = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_KEY"])
ai = genai.Client(api_key=os.environ["GEMINI_API_KEY"])

FOLDER_ID = os.environ["DRIVE_FOLDER_ID"]


def chunk_text(text: str, size: int = 800, overlap: int = 100) -> list[str]:
    step = max(1, size - overlap)
    return [text[i : i + size] for i in range(0, len(text), step) if text[i : i + size].strip()]


def main():
    # 2. FETCH GOOGLE DOCS FROM YOUR TARGET FOLDER
    results = drive.files().list(
        q=f"'{FOLDER_ID}' in parents and mimeType='application/vnd.google-apps.document' and trashed=false",
        fields="files(id, name)",
    ).execute()

    files = results.get("files", [])
    if not files:
        print("No Google Docs found in that folder.")
        return

    for file in files:
        raw_text = drive.files().export(fileId=file["id"], mimeType="text/plain").execute().decode("utf-8")

        # 3. CHUNK, EMBED & STORE IN SUPABASE
        for chunk in chunk_text(raw_text):
            emb = ai.models.embed_content(model="text-embedding-004", contents=chunk).embeddings[0].values
            supabase.table("documents").insert({
                "source_name": file["name"],
                "content": chunk,
                "embedding": emb,
            }).execute()
        print(f"Indexed: {file['name']}")


if __name__ == "__main__":
    main()
