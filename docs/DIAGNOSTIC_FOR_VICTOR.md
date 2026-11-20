# Diagnostic pentru Victor — AI Seller v4

Data snapshotului: 20.11.2026. Acest document este anonimizat și se bazează pe istoricul tehnic local; nu conține conversații sau date ale clienților.

## Simptome raportate

1. Mesajul ajunge în sistem, dar AI-ul nu răspunde în toate cazurile eligibile.
2. Comentariile la reclame nu ajung în sistem și nu primesc răspuns privat.
3. Unele comenzi complete nu sunt create în Data Core/CRM.

## Traseul de verificat

```text
Meta/Instagram webhook
  -> eventRepository: PROCESS_EVENT
  -> processEventJob: GENERATE_SHADOW_REVIEW
  -> shadowReviewJob: model + validări
     -> outbound reply: SEND_REPLY -> pre-send guard -> Meta API
     -> order draft: orders -> WRITE_ORDER -> CRM/Google Sheet
```

Fișierele principale sunt enumerate în README.

## Dovezi confirmate anterior

### Răspunsuri

Primul deploy verificat la 18.11 a avut 61 de mesaje inbound, 53 de review-uri, 10 răspunsuri și 0 comenzi AI. Au fost găsite patru cauze în contextul modelului: fereastră prea scurtă, rezolvarea produsului numai din ultimul mesaj, alegerea modelului nepersistată și oferta produsului amestecată cu taxa de livrare. Codul a fost corectat ulterior, dar rata live finală de acoperire nu este încă demonstrată.

Nu orice inbound cere răspuns AI. Trebuie separate explicit:

- răspunsul deja dat de șablonul reclamei;
- conversația preluată de operator;
- handoff-ul justificat;
- mesajul eligibil rămas fără răspuns sau handoff.

### Comentarii

Webhook-ul a primit 0 evenimente de comentarii. Cauza documentată este lipsa Advanced Access Meta pentru `pages_read_user_content`; App Review și verificarea firmei nu erau finalizate. Aceasta este o integrare incompletă, nu o dovadă că modelul a ignorat comentariul după primire.

### Comenzi

Auditul din 18.11, pe 52 de mesaje din 31 de conversații, a găsit 0 comenzi AI și 0 joburi `WRITE_ORDER`, deși două comenzi comerciale erau complete. Cauzele confirmate atunci:

- o confirmare „Da” suplimentară era obligatorie după transmiterea datelor;
- starea reprezenta un singur produs;
- limba se pierdea când ultimul mesaj era doar o cifră;
- după preluarea operatorului, detectorul comenzii nu mai era executat.

Corecturile au fost publicate în 17–19.11. Verificarea încă necesară este prima comandă reală nouă după ultimul cutoff: exact un `orders`, un `WRITE_ORDER` și un rând CRM, fără dublură.

## Criterii de acceptare

- [ ] Versiunea exactă a workerului live și ora activării sunt documentate.
- [ ] Pentru o fereastră nouă sunt raportate: inbound total, neeligibile cu motiv, eligibile, răspunsuri, handoff-uri și eligibile fără rezultat.
- [ ] O comandă reală nouă este urmărită `orders -> WRITE_ORDER -> CRM`, exact o dată.
- [ ] Cazul cu două produse este verificat sau declarat explicit handoff obligatoriu.
- [ ] După aprobarea Meta, comentariul de test „Preț?” ajunge în webhook și primește răspuns privat.

## Limite

Nu se cere backfill, retrimiterea mesajelor vechi, comenzi reale de test sau schimbări production fără acordul proprietarului.
