# Meta Direct: Messenger și Instagram Direct

**Stare:** implemented and verified locally, not configured or deployed.

Acceptanța locală este integral GREEN după curățarea baseline-ului: pe baza locală izolată `ai_seller_baseline_cleanup_final_20261111_1430`, `npm test` a trecut 109/109 fișiere și 1125/1125 teste; `npm run typecheck` și `npm run build` au ieșit cu codul `0`. Aceasta verifică implementarea locală, nu rollout-ul; detaliile sunt în ledgerul de verificare.

Această pagină descrie adaptorul local și condițiile unei eventuale conectări ulterioare. Starea de mai sus nu înseamnă că există credențiale active, abonare la webhook, staging, trafic real sau mesaje trimise.

## Endpointuri distincte

- Messenger folosește `GET|POST /webhooks/meta`; mapperul acceptă evenimente cu `object = "page"`.
- Instagram Direct folosește `GET|POST /webhooks/instagram`; mapperul acceptă numai `object = "instagram"` și ID-ul contului profesional Instagram configurat. Un eveniment `page` nu este tratat ca Instagram.
- Ambele endpointuri verifică semnătura `X-Hub-Signature-256` peste corpul brut prin HMAC SHA-256 și comparație constant-time. Instagram are rută, configurație și client outbound distincte.

## Variabile Instagram

Configurația este opțională și all-or-none. Numele de mai jos sunt goale aici; nu completa valori în acest document:

```dotenv
INSTAGRAM_APP_ID=
INSTAGRAM_PAGE_ID=
INSTAGRAM_BUSINESS_ID=
INSTAGRAM_VERIFY_TOKEN=
INSTAGRAM_APP_SECRET_FILE=
INSTAGRAM_PAGE_ACCESS_TOKEN_FILE=
INSTAGRAM_GRAPH_VERSION=
```

Dacă toate sunt absente, adaptorul Instagram este dezactivat; configurația parțială este respinsă. `INSTAGRAM_GRAPH_VERSION` poate lipsi și atunci se folosește valoarea implicită a aplicației. Secretele rămân în fișiere externe și nu se copiază în documente sau conversații.

## Cerință de autentificare și permisiuni viitoare

Implementarea țintește Instagram API with Facebook Login pentru un cont profesional legat de Facebook Page. O conectare autorizată ulterior va necesita `instagram_basic`, `instagram_manage_messages` și `pages_manage_metadata`. Permisiunile, autentificarea și legarea contului nu au fost obținute sau probate în această etapă.

## Identitate, istoric și rutare

Instagram păstrează `provider = meta`, `channel = instagram` și IGSID-ul în identitatea proprie. Messenger folosește canalul `messenger` și PSID-ul lui; ID-urile identice ca text nu unesc conversațiile.

Înaintea unui răspuns Instagram, istoricul local Instagram este compus cu istoricul Graph pentru `platform=instagram` și IGSID-ul cerut. Istoricul Graph absent, incomplet, indisponibil sau ambiguu blochează trimiterea chiar dacă există mesaje locale. Nu există fallback la istoricul Messenger sau SendPulse. Clientul Instagram și gardul de context sunt selectate numai pentru perechea exactă `meta/instagram`; rutele necunoscute eșuează închis.

`SEND_MODE`, `AI_RASPUNDE`, aprobarea, ownership-ul conversației și comutatorul comenzilor rămân autoritare. Adaptorul nu adaugă o cale de activare automată.

## Migrarea 029 și revenire

`db/migrations/029_meta_channel_identity.sql` adaugă `channel` la `provider_links`, `messages` și `outbound_replies`, face backfill înainte de `NOT NULL`, apoi aplică unicitatea pe canal pentru provider links și mesaje. Nu executa rețeta de rollback din această pagină fără o decizie și o procedură aprobate.

Înaintea rollback-ului, ambele precheck-uri de mai jos trebuie să întoarcă zero rânduri:

```sql
SELECT provider, external_id, COUNT(*)
FROM provider_links
GROUP BY provider, external_id
HAVING COUNT(*) > 1;

SELECT provider, provider_message_id, COUNT(*)
FROM messages
WHERE provider_message_id IS NOT NULL
GROUP BY provider, provider_message_id
HAVING COUNT(*) > 1;
```

Numai dacă ambele sunt goale, rețeta comentată din migrare restaurează constrângerile vechi, apoi elimină coloanele `channel`. Rollback-ul nu a fost executat. Acceptanța curentă folosește exclusiv baza locală de test; nu afirmă migrarea unei baze reale.

## Contextul operatorului și confidențialitate

Cardul de handoff poate afișa numele de afișare, ultimul mesaj inbound limitat la 280 de caractere, produsul, totalul ofertei, cantitatea, metoda de livrare din allowlist (`curier`/`poștă`) și localitatea la nivel grosier (`Transnistria`/`restul Moldovei`), motivul și acțiunea recomandată. Telefonul și emailul detectate în preview sunt mascate. Dacă mesajul conține indicatori de adresă, SKU, token sau reasoning, textul integral este înlocuit cu un placeholder fix. Metoda de livrare necunoscută sau text liber nu este afișată. Câmpurile dedicate nu expun adresa completă, SKU-ul intern, payload-ul brut, tokenuri sau reasoning-ul modelului. Detectarea adreselor formulate liber, fără indicatori expliciți, este best effort; proprietarul a acceptat această limită la 2026-11-11 pentru a păstra contextul operatorului. Textul furnizat de client este redat ca text, nu ca HTML.

## Limita de rollout

La 2026-11-11 proprietarul a aprobat conectarea și deploy-ul controlat pe staging. Aplicația Meta `Skin Look Seller`, Pagina `Skin Look` și contul profesional `skinlook.md` sunt conectate prin Facebook Login; secretul și tokenul Page sunt fișiere separate cu mod `0600`. Callbackul staging este `/webhooks/instagram`, iar abonarea contului conține numai câmpul `messages`.

Proba reală `TEST-IG-20261111-02` a fost salvată exact o dată ca mesaj inbound pe canalul `instagram`; numărul mesajelor outbound Instagram a rămas `0`. Staging a rămas `ready`, cu `SEND_MODE=off`, `AI_RASPUNDE=false` și `AI_INREGISTREAZA_COMENZI=false`. Aceasta dovedește numai recepția controlată. G4 SHADOW, orice răspuns, scriere de comandă sau activare live necesită aprobarea separată a proprietarului conform `shadow-live-launch.md`.

## Schimbarea prețurilor

Sursa e foaia `Price` din `D:\AI Projects\Price Trend Spot.xlsx`. După o modificare salvată în fișier, din `automation/ai-seller`:

```bash
bash scripts/publish-prices.sh
```

Scriptul regenerează ofertele, rulează testele de cunoștințe, încarcă fișierul și repornește numai workerul. Panoul și comutatoarele nu se schimbă. Se oprește dacă un test pică. Revenire: imaginea `skin-look-ai:rollback-prices-<dată>` și `offers.json.before` din `deploy-backups/prices-<dată>/`.
