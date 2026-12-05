// ==========================================
// Fichier : enregistrer-stat.js — v4 (avec langues)
// Méthode identique à activer-projet.js : lecture puis .set() / .update()
// ==========================================

import admin from "firebase-admin";

if (!admin.apps.length) {
    admin.initializeApp({
        credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_ADMIN_SECRET)),
        databaseURL: process.env.FIREBASE_DB_URL
    });
}

const db = admin.database();

const FORMAT_ID_PROJET = /^[A-Za-z0-9-]{8,64}$/;
const FORMAT_EVENT_ID  = /^[A-Za-z0-9-]{6,64}$/;

const JOURS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];

const PAYS_CONNUS = {
    CM: { nom: "Cameroun",      lat: 3.848,   lng: 11.502 },
    FR: { nom: "France",        lat: 46.2276, lng: 2.2137 },
    CI: { nom: "Côte d'Ivoire", lat: 7.54,    lng: -5.5471 },
    SN: { nom: "Sénégal",       lat: 14.4974, lng: -14.4524 },
    CA: { nom: "Canada",        lat: 56.1304, lng: -106.3468 },
    BE: { nom: "Belgique",      lat: 50.5039, lng: 4.4699 },
    GA: { nom: "Gabon",         lat: -0.8037, lng: 11.6094 },
    MA: { nom: "Maroc",         lat: 31.7917, lng: -7.0926 },
    US: { nom: "États-Unis",    lat: 37.0902, lng: -95.7129 },
    DE: { nom: "Allemagne",     lat: 51.1657, lng: 10.4515 },
    GB: { nom: "Royaume-Uni",   lat: 55.3781, lng: -3.4360 },
    NG: { nom: "Nigeria",       lat: 9.0820,  lng: 8.6753 },
    CG: { nom: "Congo",         lat: -4.0383, lng: 21.7587 }
};

const ENTETES_CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function reponseJson(statusCode, payload) {
    return {
        statusCode: statusCode,
        headers: Object.assign({}, ENTETES_CORS, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store"
        }),
        body: JSON.stringify(payload)
    };
}

function nomJourCameroun() {
    const dateStr = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Africa/Douala",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).format(new Date());
    const [an, m, j] = dateStr.split("-").map(Number);
    const jourSemaine = new Date(Date.UTC(an, m - 1, j)).getUTCDay();
    return JOURS[jourSemaine];
}

function detecterOs(userAgent = "", osFourni = "") {
    const propre = String(osFourni || "").toLowerCase().trim();
    if (propre === "android" || propre === "ios" || propre === "pc") {
        return propre;
    }
    const ua = String(userAgent || "").toLowerCase();
    if (/android/.test(ua)) return "android";
    if (/iphone|ipad|ipod/.test(ua)) return "ios";
    return "pc";
}

function detecterCodePays(headers = {}, paysFourni = "") {
    if (typeof paysFourni === "string" && /^[A-Za-z]{2}$/.test(paysFourni.trim())) {
        return paysFourni.trim().toUpperCase();
    }
    const candidats = [
        headers["x-country"],
        headers["x-nf-country"],
        headers["cf-ipcountry"]
    ];
    for (const val of candidats) {
        if (typeof val === "string" && /^[A-Za-z]{2}$/.test(val.trim())) {
            return val.trim().toUpperCase();
        }
    }
    return "XX";
}

function detecterCodeLangue(langueFournie) {
    if (typeof langueFournie !== "string") return "fr";
    const brut = langueFournie.trim().toLowerCase();
    const premier = brut.split(/[-,;]/)[0];
    if (/^[a-z]{2,3}$/.test(premier)) return premier;
    return "fr";
}

export async function handler(event, context) {
    if (event.httpMethod === "OPTIONS") {
        return { statusCode: 204, headers: ENTETES_CORS, body: "" };
    }
    if (event.httpMethod !== "POST") {
        return reponseJson(405, { success: false, message: "Méthode non autorisée." });
    }

    try {
        let corps = {};
        if (event.body) {
            try {
                corps = JSON.parse(event.body);
            } catch (e) {
                return reponseJson(400, { success: false, message: "Corps JSON invalide." });
            }
        }

        const idProjet = corps.id;
        if (typeof idProjet !== "string" || !FORMAT_ID_PROJET.test(idProjet)) {
            return reponseJson(400, { success: false, message: "Identifiant de projet invalide." });
        }

        const eventId = (typeof corps.eventId === "string" && FORMAT_EVENT_ID.test(corps.eventId))
            ? corps.eventId
            : null;

        // Vérifier que le projet existe
        const snapCreeLe = await db.ref(idProjet + "/creeLe").once("value");
        if (snapCreeLe.val() === null) {
            return reponseJson(404, { success: false, message: "Projet introuvable." });
        }

        const snapCleEmail = await db.ref(idProjet + "/cleEmail").once("value");
        const cleEmail = snapCleEmail.val();

        // Déduplication
        if (eventId) {
            const refEvent = db.ref(idProjet + "/_events/" + eventId);
            const snapEvent = await refEvent.once("value");
            if (snapEvent.exists()) {
                return reponseJson(200, { success: true, doublon: true, id: idProjet });
            }
            await refEvent.set({ recuLe: Date.now() });
        }

        const headers = event.headers || {};
        const userAgent = headers["user-agent"] || headers["User-Agent"] || "";
        const os = detecterOs(userAgent, corps.os);
        const codePays = detecterCodePays(headers, corps.pays);
        const codeLangue = detecterCodeLangue(corps.langue);
        const infosPays = PAYS_CONNUS[codePays] || { nom: "Pays " + codePays, lat: 0, lng: 0 };
        const jour = nomJourCameroun();
        const paysConnu = codePays !== "XX";

        // Lecture des valeurs actuelles
        const snapStats = await db.ref(idProjet + "/stats").once("value");
        const stats = snapStats.val() || {};
        
        const snapInstallsTotal = await db.ref(idProjet + "/installs_total").once("value");
        const installsTotal = Number(snapInstallsTotal.val()) || 0;

        const snapStatsTotal = await db.ref(idProjet + "/stats/installs_total").once("value");
        const statsTotal = Number(snapStatsTotal.val()) || 0;

        const jourActuel = stats.installs_par_jour && stats.installs_par_jour[jour] 
            ? (Number(stats.installs_par_jour[jour].installs) || 0) 
            : 0;

        const osActuel = Number(stats["installs_" + os]) || 0;

        let paysActuel = null;
        if (paysConnu) {
            const snapPays = await db.ref(idProjet + "/stats/pays/" + codePays).once("value");
            paysActuel = snapPays.val() || { nom: infosPays.nom, lat: infosPays.lat, lng: infosPays.lng, count: 0 };
        }

        // Lecture de la langue actuelle
        const snapLangue = await db.ref(idProjet + "/stats/langues/" + codeLangue).once("value");
        const langueActuelle = Number(snapLangue.val()) || 0;

        // Préparation de la mise à jour avec .update()
        const miseAJour = {};
        
        miseAJour["/" + idProjet + "/installs_total"] = installsTotal + 1;
        miseAJour["/" + idProjet + "/stats/installs_total"] = statsTotal + 1;
        miseAJour["/" + idProjet + "/stats/installs_par_jour/" + jour + "/installs"] = jourActuel + 1;
        miseAJour["/" + idProjet + "/stats/installs_" + os] = osActuel + 1;
        miseAJour["/" + idProjet + "/stats/langues/" + codeLangue] = langueActuelle + 1;
        
        if (paysConnu) {
            miseAJour["/" + idProjet + "/stats/pays/" + codePays] = {
                nom: paysActuel.nom || infosPays.nom,
                lat: typeof paysActuel.lat === "number" ? paysActuel.lat : infosPays.lat,
                lng: typeof paysActuel.lng === "number" ? paysActuel.lng : infosPays.lng,
                count: (Number(paysActuel.count) || 0) + 1
            };
        }

        // Compteur sous <cleEmail>/<idProjet>
        if (typeof cleEmail === "string" && cleEmail) {
            const snapEmailInstalls = await db.ref(cleEmail + "/" + idProjet + "/installs_total").once("value");
            const emailInstalls = Number(snapEmailInstalls.val()) || 0;
            miseAJour["/" + cleEmail + "/" + idProjet + "/installs_total"] = emailInstalls + 1;
        }

        // Écriture atomique
        await db.ref().update(miseAJour);

        return reponseJson(200, {
            success: true,
            id: idProjet,
            os: os,
            pays: paysConnu ? codePays : null,
            langue: codeLangue,
            jour: jour
        });

    } catch (error) {
        console.error("Erreur technique dans enregistrer-stat :", error);
        return reponseJson(500, { success: false, message: "Erreur technique." });
    }
}
