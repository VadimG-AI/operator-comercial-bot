# Bootstrap securizat VPS

## Porți

1. G2: proprietarul aprobă furnizorul, configurația și termenul înainte de cumpărare.
2. G1: proprietarul aprobă instalarea programelor înainte de orice modificare a VPS-ului.
3. Se păstrează snapshotul inițial înainte de schimbări.

## Ordinea exactă

1. Înregistrează IP-ul, regiunea și identificatorul VPS-ului, fără parole sau chei în documente.
2. Verifică amprenta SSH oferită de furnizor printr-un canal separat.
3. Creează utilizatorul non-root `skinlook-admin`, adaugă cheia SSH și acordă `sudo`.
4. Deschide o a doua sesiune și dovedește autentificarea cu cheia ca `skinlook-admin`.
5. Numai după pasul 4: dezactivează loginul SSH cu parolă și loginul direct `root`; păstrează sesiunea inițială deschisă până la retestare.
6. Activează firewallul numai după verificarea regulii SSH: intrări permise 22/TCP, 80/TCP și 443/TCP; restul blocat. PostgreSQL 5432 nu se publică.
7. Instalează numai după G1: Docker Engine/Compose din sursa oficială, actualizările automate de securitate și instrumentele minime documentate.
8. Copiază fișierele aplicației sub `/opt/skin-look-ai`; proprietar `root:skinlook-admin`, fără drept de scriere pentru alți utilizatori.
9. Creează fișierele de secrete separat pentru staging/producție, permisiuni `0600`; nu le introduce în imagini, shell history sau repository.
10. Validează mediul cu `validate-environment`, apoi randarea Compose. Confirmă că numai Caddy publică 80/443 și DB este pe rețeaua internă.
11. Activează log rotation, alertă disc la 75%/85%, alertă container unhealthy și monitor HTTPS extern ales de proprietar.
12. Rulează testul controlat: health public fără PII, login dashboard, restart, backup/restore staging. Ambele comutatoare rămân false.

## Verificare finală

- Login SSH cu cheia funcționează într-o sesiune nouă.
- Parola și root SSH sunt dezactivate abia după dovada de mai sus.
- Firewallul arată numai 22/80/443; o încercare externă la 5432 eșuează.
- Secretele sunt `0600`; Caddy livrează certificat HTTPS valid.
- Actualizările automate, rotația logurilor și alertele de disc sunt active.
