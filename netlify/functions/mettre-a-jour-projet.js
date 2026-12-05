// ==========================================
// Fichier : mettre-a-jour-projet.js
// Met à jour un projet existant :
//   - Envoie la nouvelle image sur Cloudinary
//   - Remplace dans <cleEmail>/<id> : imageUrl, nom, formule (decouverte), statut (en_attente)
//   - Remplace entièrement <id>/manifeste
//   - Conserve : creeLe, installs_total, stats, cleEmail
//   - Purge le cache CDN Netlify (tag projet-<id>)
// ==========================================

import admin from "firebase-admin";
import { randomUUID, createHash } from "crypto";
import { purgeCache } from "@netlify/cache";

if (!admin.apps.length) {
    admin.initializeApp({
        credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_ADMIN_SECRET)),
        databaseURL: process.env.FIREBASE_DB_URL
    });
}

const db = admin.database();

const TAILLE_MAX_MANIFESTE = 100000;
const TAILLE_MAX_IMAGE_OCTETS = 2 * 1024 * 1024;
const FORMAT_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/;

const ICONES_PAR_DEFAUT = [
    { src: "icons/android/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "icons/android/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "icons/android/icon-192-maskable.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
    { src: "icons/android/icon-512-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
];

function reponse(statusCode, objet) {
    return {
        statusCode: statusCode,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(objet)
    };
}

function normaliserManifeste(manifesteBrut) {
    const nomPropre = String(manifesteBrut.name || "").trim();
    const copie = { ...manifesteBrut };
    delete copie.start_url;
    delete copie.scope;
    return {
        ...copie,
        name: nomPropre,
        short_name: typeof copie.short_name === "string" && copie.short_name.trim()
            ? copie.short_name.trim().slice(0, 12)
            : nomPropre.slice(0, 12),
        display: typeof copie.display === "string" && copie.display.trim()
            ? copie.display.trim()
            : "standalone",
        orientation: typeof copie.orientation === "string" && copie.orientation.trim()
            ? copie.orientation.trim()
            : "portrait",
        background_color: typeof copie.background_color === "string" && copie.background_color.trim()
            ? copie.background_color.trim()
            : "#ffffff",
        theme_color: typeof copie.theme_color === "string" && copie.theme_color.trim()
            ? copie.theme_color.trim()
            : "#ffffff",
        icons: Array.isArray(copie.icons) && copie.icons.length > 0
            ? copie.icons
            : ICONES_PAR_DEFAUT
    };
}

async function envoyerImage(image) {
    const timestamp = Math.floor(Date.now() / 1000);
    const dossier = "icones";
    const signature = createHash("sha1")
        .update("folder=" + dossier + "&timestamp=" + timestamp + process.env.CLOUDINARY_API_SECRET)
        .digest("hex");

    const formulaire = new FormData();
    formulaire.append("file", image);
    formulaire.append("api_key", process.env.CLOUDINARY_API_KEY);
    formulaire.append("timestamp", String(timestamp));
    formulaire.append("folder", dossier);
    formulaire.append("signature", signature);

    const rep = await fetch(
        "https://api.cloudinary.com/v1_1/" + process.env.CLOUDINARY_CLOUD_NAME + "/image/upload",
        { method: "POST", body: formulaire }
    );
    const donnees = await rep.json();

    if (!rep.ok || !donnees.secure_url) {
        console.error("[Cloudinary] Échec, code :", rep.status, donnees && donnees.error ? donnees.error.message : "");
        return null;
    }
    return donnees.secure_url;
}

export async function handler(event, context) {
    if (event.httpMethod !== "POST") {
        return reponse(405, { success: false, message: "Méthode non autorisée." });
    }

    try {
        // 1. Lecture du body
        let body;
        try {
            body = JSON.parse(event.body || "{}");
        } catch (e) {
            return reponse(400, { success: false, message: "Données illisibles." });
        }

        const jeton = body.jeton;
        const projetId = body.projetId;
        const manifesteBrut = body.manifeste;
        const image = body.image;

        // 2. Validations
        if (!jeton || typeof jeton !== "string") {
            return reponse(401, { success: false, message: "Connexion Google manquante." });
        }
        if (!projetId || typeof projetId !== "string") {
            return reponse(400, { success: false, message: "Identifiant du projet manquant." });
        }
        if (!manifesteBrut || typeof manifesteBrut !== "object" || Array.isArray(manifesteBrut)) {
            return reponse(400, { success: false, message: "Manifeste manquant." });
        }
        if (typeof manifesteBrut.name !== "string" || !manifesteBrut.name.trim()) {
            return reponse(400, { success: false, message: "Le nom du projet est manquant." });
        }
        if (JSON.stringify(manifesteBrut).length > TAILLE_MAX_MANIFESTE) {
            return reponse(400, { success: false, message: "Manifeste trop volumineux." });
        }
        if (typeof image !== "string" || !image) {
            return reponse(400, { success: false, message: "L'icône du projet est manquante." });
        }
        if (image.length > (TAILLE_MAX_IMAGE_OCTETS * 4 / 3) + 200 || !FORMAT_IMAGE.test(image)) {
            return reponse(400, { success: false, message: "L'icône doit être une image PNG, JPEG ou WebP de moins de 2 Mo." });
        }

        // 3. Vérification du jeton Google
        let email;
        try {
            const decode = await admin.auth().verifyIdToken(jeton);
            email = decode.email;
        } catch (e) {
            return reponse(401, { success: false, message: "Connexion Google invalide. Reconnectez-vous." });
        }
        if (!email) {
            return reponse(401, { success: false, message: "Adresse email introuvable." });
        }

        const cleEmail = email.trim().toLowerCase().replace(/\./g, ",").replace(/[#$\[\]\/]/g, "_");

        // 4. Vérifier que le projet appartient bien à cet utilisateur
        const snapProjetUtilisateur = await db.ref(cleEmail + "/" + projetId).once("value");
        if (!snapProjetUtilisateur.exists()) {
            return reponse(403, { success: false, message: "Ce projet ne vous appartient pas." });
        }

        // 5. Vérifier que le projet existe dans le nœud principal
        const snapProjetPrincipal = await db.ref(projetId).once("value");
        if (!snapProjetPrincipal.exists()) {
            return reponse(404, { success: false, message: "Projet introuvable." });
        }

        // 6. Normaliser le manifeste
        const manifeste = normaliserManifeste(manifesteBrut);

        // 7. Envoyer la nouvelle image à Cloudinary
        const imageUrl = await envoyerImage(image);
        if (!imageUrl) {
            return reponse(502, { success: false, message: "L'envoi de l'icône a échoué. Réessayez." });
        }

        // 8. Mise à jour dans Firebase
        const miseAJour = {};

        // <cleEmail>/<id> : imageUrl, nom, formule, statut
        miseAJour[cleEmail + "/" + projetId + "/imageUrl"] = imageUrl;
        miseAJour[cleEmail + "/" + projetId + "/nom"] = manifeste.name;
        miseAJour[cleEmail + "/" + projetId + "/formule"] = "decouverte";
        miseAJour[cleEmail + "/" + projetId + "/statut"] = "en_attente";

        // <id>/manifeste : remplacé entièrement
        miseAJour[projetId + "/manifeste"] = manifeste;

        await db.ref().update(miseAJour);

        console.log("[Mise à jour] Projet " + projetId + " mis à jour.");

        // 9. Purge du cache CDN Netlify (par tag)
        try {
            await purgeCache({ tags: ["projet-" + projetId] });
            console.log("[Mise à jour] Cache CDN purgé pour le tag projet-" + projetId);
        } catch (e) {
            console.warn("[Mise à jour] Échec purge CDN (non bloquant) :", e);
        }

        return reponse(200, { success: true });

    } catch (error) {
        console.error("Erreur technique dans mettre-a-jour-projet :", error);
        return reponse(500, { success: false, message: "Erreur technique lors de la mise à jour." });
    }
}
