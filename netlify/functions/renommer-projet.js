// ==========================================
// Fichier : renommer-projet.js
// Renomme un projet : met à jour le nom dans le manifeste ET
// dans l'entrée sous <cleEmail>/<id>. Ne touche pas au short_name.
// ==========================================

import admin from "firebase-admin";

if (!admin.apps.length) {
    admin.initializeApp({
        credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_ADMIN_SECRET)),
        databaseURL: process.env.FIREBASE_DB_URL
    });
}

const db = admin.database();

const LONGUEUR_MAX_NOM = 60;

function reponse(statusCode, objet) {
    return {
        statusCode: statusCode,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(objet)
    };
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
        const nouveauNom = body.nouveauNom;

        // 2. Validations
        if (!jeton || typeof jeton !== "string") {
            return reponse(401, { success: false, message: "Connexion Google manquante." });
        }
        if (!projetId || typeof projetId !== "string") {
            return reponse(400, { success: false, message: "Identifiant du projet manquant." });
        }
        if (typeof nouveauNom !== "string" || !nouveauNom.trim()) {
            return reponse(400, { success: false, message: "Le nouveau nom est obligatoire." });
        }
        const nomPropre = nouveauNom.trim();
        if (nomPropre.length > LONGUEUR_MAX_NOM) {
            return reponse(400, { success: false, message: "Le nom ne doit pas dépasser " + LONGUEUR_MAX_NOM + " caractères." });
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

        // 5. Vérifier que le projet existe bien dans le nœud principal
        const snapProjetPrincipal = await db.ref(projetId).once("value");
        if (!snapProjetPrincipal.exists()) {
            return reponse(404, { success: false, message: "Projet introuvable." });
        }

        // 6. Mise à jour des deux nœuds en une seule opération
        const miseAJour = {};
        miseAJour[projetId + "/manifeste/name"] = nomPropre;
        miseAJour[cleEmail + "/" + projetId + "/nom"] = nomPropre;

        await db.ref().update(miseAJour);

        console.log("[Renommage] Projet " + projetId + " renommé en : " + nomPropre);

        return reponse(200, { success: true });

    } catch (error) {
        console.error("Erreur technique dans renommer-projet :", error);
        return reponse(500, { success: false, message: "Erreur technique lors du renommage." });
    }
}
