// ==========================================
// Fichier : supprimer-projet.js
// Supprime un projet :
//   1. L'image sur Cloudinary (si échec → on continue quand même)
//   2. Le nœud <cleEmail>/<id> dans Firebase
//   3. Le nœud <id> dans Firebase
//   4. Le cache CDN Netlify du manifeste (via cache tag)
// ==========================================

import admin from "firebase-admin";
import { createHash } from "crypto";
import { purgeCache } from "@netlify/cache";

if (!admin.apps.length) {
    admin.initializeApp({
        credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_ADMIN_SECRET)),
        databaseURL: process.env.FIREBASE_DB_URL
    });
}

const db = admin.database();

function reponse(statusCode, objet) {
    return {
        statusCode: statusCode,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(objet)
    };
}

// Extrait la public_id d'une URL Cloudinary
// Ex : https://res.cloudinary.com/xxx/image/upload/v123/icones/abc.png
//   → "icones/abc"  (sans l'extension)
function extrairePublicId(imageUrl) {
    if (typeof imageUrl !== "string" || !imageUrl) return null;
    try {
        const url = new URL(imageUrl);
        const match = url.pathname.match(/\/image\/upload\/(?:v\d+\/)?(.+)$/);
        if (!match) return null;
        // Retire l'extension
        return match[1].replace(/\.[^.\/]+$/, "");
    } catch (e) {
        return null;
    }
}

// Supprime une image sur Cloudinary (renvoie true si OK ou si déjà absente)
async function supprimerImageCloudinary(publicId) {
    if (!publicId) return false;

    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHash("sha1")
        .update("public_id=" + publicId + "&timestamp=" + timestamp + process.env.CLOUDINARY_API_SECRET)
        .digest("hex");

    const params = new URLSearchParams();
    params.append("public_id", publicId);
    params.append("api_key", process.env.CLOUDINARY_API_KEY);
    params.append("timestamp", String(timestamp));
    params.append("signature", signature);

    const rep = await fetch(
        "https://api.cloudinary.com/v1_1/" + process.env.CLOUDINARY_CLOUD_NAME + "/image/destroy",
        { method: "POST", body: params }
    );
    const donnees = await rep.json();

    if (!rep.ok) {
        console.warn("[Cloudinary] Échec suppression :", rep.status, donnees && donnees.error ? donnees.error.message : "");
        return false;
    }
    // Cloudinary renvoie { result: "ok" } ou { result: "not found" }
    return donnees.result === "ok" || donnees.result === "not found";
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

        if (!jeton || typeof jeton !== "string") {
            return reponse(401, { success: false, message: "Connexion Google manquante." });
        }
        if (!projetId || typeof projetId !== "string") {
            return reponse(400, { success: false, message: "Identifiant du projet manquant." });
        }

        // 2. Vérification du jeton Google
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

        // 3. Vérifier que le projet appartient bien à cet utilisateur
        const snapProjetUtilisateur = await db.ref(cleEmail + "/" + projetId).once("value");
        if (!snapProjetUtilisateur.exists()) {
            return reponse(403, { success: false, message: "Ce projet ne vous appartient pas." });
        }

        const projetUtilisateur = snapProjetUtilisateur.val() || {};
        const imageUrl = projetUtilisateur.imageUrl || "";

        // 4. Suppression Cloudinary (si échec → on continue quand même)
        const publicId = extrairePublicId(imageUrl);
        if (publicId) {
            try {
                await supprimerImageCloudinary(publicId);
            } catch (e) {
                console.warn("[Cloudinary] Exception lors de la suppression :", e);
            }
        }

        // 5. Suppression Firebase : les deux nœuds en une seule opération
        const suppression = {};
        suppression[cleEmail + "/" + projetId] = null;
        suppression[projetId] = null;

        await db.ref().update(suppression);

        console.log("[Suppression] Projet " + projetId + " supprimé de Firebase.");

        // 6. Purge du cache CDN Netlify (par tag)
        try {
            await purgeCache({ tags: ["projet-" + projetId] });
            console.log("[Suppression] Cache CDN purgé pour le tag projet-" + projetId);
        } catch (e) {
            console.warn("[Suppression] Échec purge CDN (non bloquant) :", e);
        }

        return reponse(200, { success: true });

    } catch (error) {
        console.error("Erreur technique dans supprimer-projet :", error);
        return reponse(500, { success: false, message: "Erreur technique lors de la suppression." });
    }
}
