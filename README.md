# MyAiOffice

**MyAiOffice**, kullanıcının farklı rollerde ve modellerde AI çalışanlar tanımlayabildiği, tüm ekiple **tek bir sohbet ekranından** iletişim kurabildiği, düşük token tüketimli hibrit hafızaya sahip yerel-öncelikli (local-first) otonom bir AI Ofis sistemidir.

---

## Temel Özellikler

- **Özelleştirilebilir AI Ekibi & Canlı Model Değişimi (`Hot-Swap`):**
  - Her çalışan (`@router`, `@manager`, `@backend`, `@frontend`, `@qa` ve özel roller) için sağlayıcı, model, sistem istemi, sıcaklık ve araç/MCP yetkileri çalışma anında değiştirilebilir.
  - Desteklenen sağlayıcılar: **OpenAI**, **Anthropic**, **Google Gemini**, **OpenRouter**, **Ollama** (yerel modeller) ve **Yerel CLI Ajanları** (`agy`, `gemini`, `claude`, `codex`, özel CLI).
- **Tek Sohbet Ekranı & Akıllı Yönlendirme:**
  - Ucuz/hızlı yönlendirici model gelen mesajı yanıtlar, `@ajan` etiketine aktarır veya karmaşık görevleri Yönetici ajana planlatır.
  - Ajanların kendi aralarındaki iç tartışmaları (`internal_discussion`) ve araç çağrıları (`tool_trace`) ana akışı kalabalıklaştırmadan katlanabilir kartlarda gösterilir.
- **3 Katmanlı Hibrit Hafıza & Token Tasarrufu:**
  1. **Statik Önbellek Öneki:** Rol tanımı ve `git HEAD` tabanlı proje özeti (Anthropic Prompt Caching uyumlu).
  2. **Yapılandırılmış Çalışma Belleği:** Aktif görev durumu, kayan sohbet özeti (`rolling_summary`) ve son `K` mesaj.
  3. **Seçici Geçmiş Getirme:** SQLite **FTS5 (BM25)** + **Float32Array kosinüs benzerliği** birleşimli **RRF (`k=60`)** araması (projeler arası tam `project_id` izolasyonuyla).
- **Paralel Git Worktree & Git-Siz Klasör Desteği:**
  - Git depolarında her alt görev izole `.ai-office/worktrees/<subtask-id>` içinde paralel çalışır ve yalnızca yerel `ai-office/task-<id>` dalında birleşir (`main` dalına dokunulmaz).
  - Henüz Git başlatılmamış yeni proje klasörlerinde ise `local-workspace` modunda doğrudan proje klasörü üzerinde güvenli şekilde çalışır.
- **Onay Kapısı (`PolicyGate`) & Kapatılabilir Devre Kesiciler:**
  - `git push`, ana dala `merge`/`rebase`, `deploy`, çalışma alanı dışı erişim, `.env` okuma ve dış etkili MCP çağrıları kod seviyesinde yakalanıp **Onay Kuyruğu**na düşürülür.
  - Bütçe, maksimum tur, tartışma turu ve 3x aynı hata devre kesicileri görev veya proje bazında açılıp kapatılabilir (`PolicyGate` onayı her zaman aktif kalır).
- **MCP Merkezi & Uzaktan Bildirimler:**
  - Rol bazlı `stdio`, `SSE` ve `Streamable HTTP` MCP sunucuları.
  - Masaüstü bildirimleri, Webhook ve Telegram Bot entegrasyonu (onay/red desteği).
- **Basit Mod (Yerel-Öncelikli Öğrenme Modu):**
  - Üst bardan tek tuşla açılır; yalnızca yerel modellerle (**Ollama** ve yerel CLI ajanları: `agy`, `gemini`, `claude`, `codex`, `custom`) çalışır.
  - Sağ panelde canlı 4 adımlı **Orkestratör Akışı** (`Girdi` → `Yönlendirme (@router)` → `Yerel Ajan & Araçlar` → `Sonuç`) ile AI ajan mantığını adım adım gösterir.
  - Projede henüz yerel ajan yoksa tespit edilen yerel motorlarla **Tek Tıkla Yerel Ekibi Kur** kurulum kartını sunar.

---

## Mimari (Monorepo)

```text
MyAiOfice/
├── packages/
│   ├── shared/     # Zod şemaları, DTO tipleri, REST & WebSocket sözleşmeleri
│   └── core/       # node:sqlite kalıcılık, LLM/CLI adaptörleri, 3 katmanlı hafıza,
│                   # Git Worktree, PolicyGate, McpHub ve Otonom DAG Orkestratörü
└── apps/
    ├── daemon/     # Fastify 5 REST API + WebSocket yayın sunucusu (127.0.0.1:4310)
    └── web/        # Next.js 15 + React 19 + Tailwind CSS 4 + Zustand Tek Sohbet Arayüzü (127.0.0.1:3000)
```

---

## Sohbet ve görev modu

- **Sohbet (varsayılan):** `@agy merhaba` veya düz mesaj doğrudan sohbettir; görev, worktree, DAG veya araç şeması oluşmaz. Modele yalnızca mesajınız gider (API sağlayıcılarda son 4 sohbet mesajı eklenir; CLI ajanlarda oturum sürekliliği `-c` ile sağlanır).
- **Görev:** Planlama sizin tetiklemenizle başlar: `/gorev <iş>` veya `/task <iş>` (`@ajan /gorev ...` ile belirli ajana atanır). Router kod/dosya işi olarak sınıflandırırsa da görev başlar.

---

## Gereksinimler

- **Node.js** `>= 22` (Node 26 LTS üzerinde yerleşik `node:sqlite` + FTS5 ile ek C++ derleyici gerektirmeden çalışır)
- **npm** `>= 10`
- **Git** *(opsiyonel; Git olmayan klasörlerde doğrudan yerel çalışma alanı modu devreye girer)*

---

## Kurulum ve Çalıştırma

```powershell
# 1. Bağımlılıkları kur ve tüm çalışma alanlarını derle
npm install
npm run build

# 2. Arka plan servisini başlat (http://127.0.0.1:4310 & ws://127.0.0.1:4310/ws)
npm run dev:daemon

# 3. Ayrı bir terminalde Web arayüzünü başlat (http://127.0.0.1:3000)
npm run dev:web
```

Tarayıcıda **`http://127.0.0.1:3000`** adresini açıp **"Yerel Proje Bağla"** ile bir klasör seçtikten sonra çalışanlarınızı düzenleyebilirsiniz.

---

## Yerel CLI Ajanları ve Ollama Kurulumu

MyAiOffice'in **Basit Mod** veya **Yerel CLI Ajanı** sağlayıcılarıyla çalışması için aşağıdaki araçlardan dilediklerinizi kurup terminalde ilk giriş (login) işlemini bir kez tamamlamanız yeterlidir. Sistem kurulu CLI araçlarını ve çalışan Ollama modellerini otomatik algılar.

### Antigravity CLI (`agy`)

- **Windows (PowerShell):**
  ```powershell
  irm https://antigravity.google/cli/install.ps1 | iex
  ```
- **macOS / Linux:**
  ```bash
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  ```
- **İlk çalıştırma ve giriş:** Terminalde `agy` komutunu çalıştırıp tarayıcı üzerinden Google hesabınızla oturum açın.

### OpenAI Codex CLI (`codex`)

- **Kurulum (npm):**
  ```powershell
  npm install -g @openai/codex
  ```
- **Doğrulama ve giriş:**
  ```powershell
  codex --version
  codex
  ```
  *(İlk çalıştırmada ChatGPT hesabınız veya OpenAI API anahtarınız ile giriş yapmanız istenir.)*

### Claude Code CLI (`claude`)

- **Windows (PowerShell — önerilen):** *(Ön koşul: Git for Windows kurulu olmalıdır)*
  ```powershell
  irm https://claude.ai/install.ps1 | iex
  ```
- **macOS / Linux:**
  ```bash
  curl -fsSL https://claude.ai/install.sh | bash
  ```
- **Alternatif kurulum (npm):**
  ```powershell
  npm install -g @anthropic-ai/claude-code
  ```
- **Doğrulama ve giriş:**
  ```powershell
  claude --version
  claude
  ```
  *(Claude hesabınızla giriş yapın.)*

### Gemini CLI (`gemini`) *(opsiyonel)*

```powershell
npm install -g @google/gemini-cli
```

### Ollama (Yerel LLM) *(opsiyonel)*

```powershell
ollama serve
ollama pull qwen2.5-coder:7b
```

---

## Ortam Değişkenleri (İsteğe Bağlı)

Kullanacağınız sağlayıcıya göre daemon başlatılmadan önce ayarlayabilirsiniz:

| Değişken | Açıklama |
| :--- | :--- |
| `OPENAI_API_KEY` | OpenAI modelleri için API anahtarı |
| `ANTHROPIC_API_KEY` | Anthropic Claude modelleri için API anahtarı |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Google Gemini API modelleri için anahtar |
| `OPENROUTER_API_KEY` | OpenRouter modelleri için API anahtarı |
| `OLLAMA_BASE_URL` | Yerel Ollama adresi (varsayılan: `http://127.0.0.1:11434/v1`) |
| `MYAIOFFICE_PORT` | Daemon portu (varsayılan: `4310`) |
| `MYAIOFFICE_DB_PATH` | SQLite veritabanı yolu (varsayılan: `~/.myaioffice/ai-office.db`) |
| `MYAIOFFICE_TELEGRAM_BOT_TOKEN` | Telegram bildirim botu token'ı |
| `MYAIOFFICE_TELEGRAM_CHAT_ID` | Telegram hedef sohbet kimliği |
| `MYAIOFFICE_TELEGRAM_WEBHOOK_SECRET` | Telegram webhook doğrulama gizli anahtarı |

---

## Test ve Doğrulama

```powershell
npm run typecheck
npm run build
npm run test
```
