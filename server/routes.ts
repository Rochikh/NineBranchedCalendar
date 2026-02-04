import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { randomBytes } from "crypto";
import { contentDataSchema, contentTypeSchema, insertContentSchema, insertSettingsSchema, contactMessageSchema } from "@shared/schema";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { pool } from "./db";
import { z } from "zod";
import { ZodError } from "zod";
import cors from "cors";
import cookieParser from "cookie-parser";
import express from "express";
import nodemailer from "nodemailer";

// Extend express-session declarations to include token
declare module 'express-session' {
  export interface Session {
    token?: string;
  }
}

// Fixed admin password
const ADMIN_PASSWORD = "9999";

// Importer script d'initialisation de la base de données
import { createTables } from './db-init';

// Initialize settings on startup
const initializeDatabase = async () => {
  try {
    // Créer les tables si elles n'existent pas
    await createTables();
    // Initialize settings if they don't exist
    await storage.getSettings() || await storage.initializeSettings();
    console.log("Database initialized successfully");
  } catch (error) {
    console.error("Error initializing database:", error);
  }
};

// SOLUTION AVEC SECRET PARTAGÉ : Protection simple mais efficace
// Utilisant une clé statique pour authentifier les requêtes administratives

// Secret d'administration - ATTENTION: En production, utiliser une variable d'environnement!
// Ce secret ne devrait jamais être stocké en clair dans le code en production
const ADMIN_SECRET = 'qP7XbCdR8sT9vZ2a3wF5gH6jK1mN4pL'; // Secret complexe pour l'exemple

const requireAuth = (req: Request, res: Response, next: NextFunction) => {
  console.log('🔐 Auth check for:', req.method, req.url);
  
  // Méthode 1: Vérifier l'en-tête X-Admin-Secret
  const adminSecret = req.headers['x-admin-secret'];
  if (adminSecret === ADMIN_SECRET) {
    console.log('✅ Valid admin secret in X-Admin-Secret header - Access granted');
    return next();
  }
  
  // Méthode 2: Vérifier l'en-tête Authorization avec format "Secret [token]"
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Secret ')) {
    const secretFromHeader = authHeader.substring(7);
    if (secretFromHeader === ADMIN_SECRET) {
      console.log('✅ Valid admin secret in Authorization header - Access granted');
      return next();
    }
  }
  
  // Méthode 3: En développement uniquement, vérifier aussi les sessions/cookies
  if (process.env.NODE_ENV === 'development') {
    // 3.1. Vérifier la session
    if (req.session && req.session.token) {
      console.log('✅ Session token found - Development mode auth accepted');
      return next();
    }
    
    // 3.2. Vérifier le cookie direct
    const authTokenCookie = req.cookies?.auth_token;
    if (authTokenCookie) {
      console.log('🍪 Direct cookie token found - Development mode auth accepted');
      // Restaurer le token dans la session
      req.session.token = authTokenCookie;
      return next();
    }
  }
  
  console.log('❌ No valid authentication found - Access denied');
  console.log('💡 Auth debug - Headers present:', Object.keys(req.headers).join(', '));
  return res.status(401).json({ message: "Unauthorized: Please log in to access this resource" });
};

export async function registerRoutes(app: Express): Promise<Server> {
  // Affiche les informations sur l'environnement
  const isDevelopment = process.env.NODE_ENV === 'development';
  const storageType = isDevelopment ? 'PostgreSQL' : 'File';
  console.log(`
🌟 ====================================== 🌟
🔧 Environment: ${process.env.NODE_ENV || 'production'}
💾 Storage Type: ${storageType}
📁 Current Directory: ${process.cwd()}
🌟 ====================================== 🌟
  `);
  
  // Create and configure PostgreSQL session store
  const PgSession = connectPgSimple(session);

  // Create session table if it doesn't exist
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "session" (
      "sid" varchar NOT NULL COLLATE "default",
      "sess" json NOT NULL,
      "expire" timestamp(6) NOT NULL,
      CONSTRAINT "session_pkey" PRIMARY KEY ("sid")
    )
  `);

  // Setup session middleware with PostgreSQL store
  app.use(session({
    store: new PgSession({
      pool,
      tableName: 'session'
    }),
    secret: process.env.SESSION_SECRET || "ridvan-calendar-secret",
    resave: false,
    saveUninitialized: false,
    cookie: { 
      // En production, le cookie secure ne fonctionne qu'avec HTTPS
      // Désactivons-le pour le moment pour résoudre le problème d'authentification
      secure: false, 
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 jours pour une plus longue persistance
      // Ces paramètres supplémentaires aident avec la compatibilité cross-site
      httpOnly: true,
      sameSite: 'lax'
    }
  }));
  
  // Auth routes
  // Créer une clé d'API unique pour cette session
  // Cette approche est simple mais efficace pour un petit projet
  // Dans un vrai projet de production, utilisez un système plus robuste
  let ADMIN_API_KEY = '';

  app.post("/api/login", async (req, res) => {
    try {
      console.log('📥 Login attempt received');
      const { password } = req.body;
      
      if (password !== ADMIN_PASSWORD) {
        console.log('❌ Login failed - Invalid password');
        return res.status(401).json({ message: "Invalid password" });
      }
      
      // Générer une nouvelle clé API - solution simple mais efficace
      ADMIN_API_KEY = randomBytes(32).toString("hex");
      console.log('🔑 Generated new admin API key');
      
      // Stocker dans la session aussi comme backup
      req.session.token = ADMIN_API_KEY;
      console.log('💾 Token added to session object');
      
      // Set a cookie directly to ensure it works across environments
      res.cookie('auth_token', ADMIN_API_KEY, {
        httpOnly: true,
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        secure: false,
        sameSite: 'lax',
        path: '/' // Assurer que le cookie est disponible sur tous les chemins
      });
      console.log('🍪 Direct auth cookie set');
      
      // Save session explicitly
      req.session.save((err) => {
        if (err) {
          console.error("❌ Session save error:", err);
          return res.status(500).json({ message: "Error saving session" });
        }
        
        // Envoyer la clé API au client pour qu'il puisse l'utiliser dans les en-têtes
        console.log('✅ Login successful - Session saved');
        return res.status(200).json({ 
          message: "Login successful",
          apiKey: ADMIN_API_KEY // Envoyer la clé API au client
        });
      });
    } catch (error) {
      console.error("❌ Login error:", error);
      return res.status(500).json({ message: "Error during login" });
    }
  });
  
  app.post("/api/logout", (req, res) => {
    console.log('📤 Logout attempt received');
    
    // Supprimer aussi le cookie direct
    res.clearCookie('auth_token');
    console.log('🍪 Auth cookie cleared');
    
    // Simply destroy the session
    req.session.destroy((err) => {
      if (err) {
        console.error("❌ Session destruction error:", err);
        return res.status(500).json({ message: "Error during logout" });
      }
      
      console.log('✅ Logout successful - Session destroyed');
      return res.status(200).json({ message: "Logout successful" });
    });
  });
  
  app.get("/api/auth/status", async (req, res) => {
    try {
      console.log('🔍 Auth status check');
      console.log('🔍 Headers:', Object.keys(req.headers));
      
      // 1. Vérifier l'en-tête d'autorisation
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const tokenFromHeader = authHeader.substring(7);
        
        if (tokenFromHeader === ADMIN_API_KEY) {
          console.log('✅ Valid API key in header - User is authenticated');
          // Synchroniser aussi le token de session
          req.session.token = tokenFromHeader;
          return res.status(200).json({ isLoggedIn: true });
        }
      }
      
      // 2. Vérifier la session
      if (req.session.token) {
        if (req.session.token === ADMIN_API_KEY) {
          console.log('✅ Session token found and valid');
          return res.status(200).json({ isLoggedIn: true });
        } else {
          console.log('⚠️ Session token exists but is invalid (expired/outdated)');
        }
      }
      
      // 3. Vérifier les cookies directs
      const authTokenCookie = req.cookies?.auth_token;
      if (authTokenCookie) {
        console.log('🍪 Direct cookie token found');
        
        if (authTokenCookie === ADMIN_API_KEY) {
          console.log('✅ Valid cookie token - restoring session');
          // Restaurer le token dans la session pour les prochaines requêtes
          req.session.token = authTokenCookie;
          return res.status(200).json({ isLoggedIn: true });
        } else {
          console.log('⚠️ Cookie token exists but is invalid (expired/outdated)');
        }
      }
      
      console.log('❌ No valid auth token found - User is not authenticated');
      return res.status(200).json({ isLoggedIn: false });
    } catch (error) {
      console.error("❌ Auth status error:", error);
      return res.status(200).json({ isLoggedIn: false });
    }
  });
  
  // Settings routes
  app.get("/api/settings", async (req, res) => {
    try {
      let settings = await storage.getSettings();
      
      if (!settings) {
        settings = await storage.initializeSettings();
      }
      
      return res.status(200).json(settings);
    } catch (error) {
      console.error("Get settings error:", error);
      return res.status(500).json({ message: "Error fetching settings" });
    }
  });
  
  app.put("/api/settings", requireAuth, async (req, res) => {
    console.log("📥 PUT /api/settings - Received request with body:", req.body);
    try {
      const updatedSettings = req.body;
      
      console.log("📋 Validating settings data:", updatedSettings);
      const validatedData = insertSettingsSchema.partial().parse(updatedSettings);
      console.log("✅ Settings data validation passed");
      
      console.log("💾 Attempting to update settings in database with:", validatedData);
      try {
        const settings = await storage.updateSettings(validatedData);
        console.log("✅ Settings successfully updated in database:", settings);
        return res.status(200).json(settings);
      } catch (dbError: any) {
        console.error("❌ DATABASE ERROR during settings update:", dbError);
        console.error("Error details:", { 
          message: dbError.message || "Unknown error", 
          code: dbError.code || "UNKNOWN", 
          stack: dbError.stack || "No stack trace" 
        });
        return res.status(500).json({ 
          message: "Database error while updating settings", 
          error: dbError.message || "Unknown database error",
          code: dbError.code || "UNKNOWN"
        });
      }
    } catch (error: any) {
      console.error("❌ SETTINGS UPDATE ERROR:", error);
      
      if (error instanceof ZodError) {
        console.error("📋 Validation error details:", error.errors);
        return res.status(400).json({ 
          message: "Invalid settings data", 
          errors: error.errors 
        });
      }
      
      console.error("⚠️ Unexpected error type:", error.constructor?.name || "Unknown");
      return res.status(500).json({ 
        message: "Error updating settings",
        error: error.message || "Unknown error"
      });
    }
  });
  
  // Content routes
  app.get("/api/content/:day", async (req, res) => {
    try {
      const day = parseInt(req.params.day);
      
      if (isNaN(day) || day < 1 || day > 30) {
        return res.status(400).json({ message: "Invalid day parameter. Must be between 1 and 30." });
      }
      
      console.log(`Getting content for specific day: ${day}`);
      let contentItem = await storage.getContent(day);
      
      if (!contentItem) {
        return res.status(404).json({ message: `No content found for day ${day}` });
      }
      
      // Retourner l'objet contentItem directement, pas dans un tableau
      return res.status(200).json([contentItem]); // On garde le format tableau pour éviter de changer le frontend à nouveau
    } catch (error) {
      console.error(`Get content error for day ${req.params.day}:`, error);
      return res.status(500).json({ message: "Error fetching content" });
    }
  });
  
  app.get("/api/content", async (req, res) => {
    try {
      const content = await storage.getAllContent();
      return res.status(200).json(content);
    } catch (error) {
      console.error("Get all content error:", error);
      return res.status(500).json({ message: "Error fetching all content" });
    }
  });
  
  app.put("/api/content/:day", requireAuth, async (req, res) => {
    const day = parseInt(req.params.day);
    console.log(`📥 PUT /api/content/${day} - Received request with body:`, req.body);
    
    try {
      if (isNaN(day) || day < 1 || day > 30) {
        console.log(`❌ Invalid day parameter: ${day}`);
        return res.status(400).json({ message: "Invalid day parameter. Must be between 1 and 30." });
      }
      
      const { title, type, content: contentData } = req.body;
      console.log(`📋 Processing content update for day ${day}:`, { title, type, contentDataKeys: Object.keys(contentData || {}) });
      
      // Validation steps with detailed logging
      console.log(`📋 Validating content type: ${type}`);
      const validatedType = contentTypeSchema.parse(type);
      
      console.log(`📋 Validating content data for type ${type}:`, contentData);
      contentDataSchema.parse(contentData);
      console.log("✅ Content data validation passed");
      
      // Database update with error handling
      console.log(`💾 Attempting to update content in database for day ${day}`);
      try {
        const updatedContent = await storage.updateContent(day, {
          title,
          type: validatedType,
          content: contentData
        });
        console.log(`✅ Content successfully updated for day ${day}:`, updatedContent);
        return res.status(200).json(updatedContent);
      } catch (dbError: any) {
        console.error(`❌ DATABASE ERROR during content update for day ${day}:`, dbError);
        console.error("Error details:", { 
          message: dbError.message || "Unknown error", 
          code: dbError.code || "UNKNOWN", 
          stack: dbError.stack || "No stack trace" 
        });
        return res.status(500).json({ 
          message: "Database error while updating content", 
          error: dbError.message || "Unknown database error",
          code: dbError.code || "UNKNOWN"
        });
      }
    } catch (error: any) {
      console.error(`❌ CONTENT UPDATE ERROR for day ${day}:`, error);
      
      if (error instanceof ZodError) {
        console.error("📋 Validation error details:", error.errors);
        return res.status(400).json({ 
          message: "Invalid content data", 
          errors: error.errors 
        });
      }
      
      console.error("⚠️ Unexpected error type:", error.constructor?.name || "Unknown");
      return res.status(500).json({ 
        message: "Error updating content",
        error: error.message || "Unknown error"
      });
    }
  });
  
  // Route pour supprimer un contenu
  app.delete("/api/content/:day", requireAuth, async (req, res) => {
    try {
      const day = parseInt(req.params.day);
      
      if (isNaN(day) || day < 1 || day > 30) {
        return res.status(400).json({ message: "Invalid day parameter. Must be between 1 and 30." });
      }
      
      await storage.deleteContent(day);
      
      return res.status(200).json({ message: `Content for day ${day} deleted successfully` });
    } catch (error) {
      console.error(`Delete content error for day ${req.params.day}:`, error);
      return res.status(500).json({ message: "Error deleting content" });
    }
  });

  // Contact form route - Send email
  app.post("/api/contact", async (req, res) => {
    try {
      console.log('📧 Contact form submission received');
      
      // Check required SMTP configuration
      const smtpHost = process.env.SMTP_HOST;
      const smtpPort = process.env.SMTP_PORT;
      const smtpUser = process.env.SMTP_USER;
      const smtpPass = process.env.SMTP_PASS;
      
      if (!smtpHost || !smtpPort || !smtpUser || !smtpPass) {
        console.error('❌ SMTP configuration missing');
        return res.status(500).json({ 
          message: "La configuration email n'est pas complète. Veuillez contacter l'administrateur." 
        });
      }
      
      // Validate the request body
      const validatedData = contactMessageSchema.parse(req.body);
      
      // Create transporter with SMTP settings
      const port = parseInt(smtpPort);
      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: port,
        secure: port === 465, // Use SSL for port 465, STARTTLS for 587
        auth: {
          user: smtpUser,
          pass: smtpPass,
        },
        tls: {
          rejectUnauthorized: false // Accept self-signed certificates
        },
        debug: true,
        logger: true
      });
      
      // Verify connection before sending
      try {
        await transporter.verify();
        console.log('✅ SMTP connection verified successfully');
      } catch (verifyError: any) {
        console.error('❌ SMTP verification failed:', verifyError.message);
        return res.status(500).json({ 
          message: "Impossible de se connecter au serveur email. Vérifiez les identifiants SMTP." 
        });
      }
      
      // Email content
      const contactEmail = process.env.CONTACT_EMAIL || smtpUser;
      const mailOptions = {
        from: `"Calendrier de Riḍván" <${smtpUser}>`,
        to: contactEmail,
        replyTo: validatedData.email,
        subject: `[Contact] ${validatedData.subject}`,
        html: `
          <h2>Nouveau message de contact</h2>
          <p><strong>Nom:</strong> ${validatedData.name}</p>
          <p><strong>Email:</strong> ${validatedData.email}</p>
          <p><strong>Sujet:</strong> ${validatedData.subject}</p>
          <hr>
          <h3>Message:</h3>
          <p>${validatedData.message.replace(/\n/g, '<br>')}</p>
        `,
        text: `
Nouveau message de contact

Nom: ${validatedData.name}
Email: ${validatedData.email}
Sujet: ${validatedData.subject}

Message:
${validatedData.message}
        `,
      };
      
      // Send email
      await transporter.sendMail(mailOptions);
      console.log('✅ Contact email sent successfully');
      
      return res.status(200).json({ message: "Message envoyé avec succès" });
    } catch (error: any) {
      console.error('❌ Contact form error:', error);
      
      if (error instanceof ZodError) {
        return res.status(400).json({ 
          message: "Données invalides", 
          errors: error.errors 
        });
      }
      
      return res.status(500).json({ 
        message: "Erreur lors de l'envoi du message. Veuillez réessayer plus tard." 
      });
    }
  });

  // Diagnostic route to check database connection and permissions
  app.get("/api/diagnostic", async (req, res) => {
    const isDevelopment = process.env.NODE_ENV === 'development';
    const diagnosticInfo: any = {
      environment: process.env.NODE_ENV || 'production',
      storageType: 'PostgreSQL',
      workingDirectory: process.cwd(),
      timestamp: new Date().toISOString(),
      auth: {
        hasCookies: !!req.cookies && Object.keys(req.cookies).length > 0,
        cookieCount: req.cookies ? Object.keys(req.cookies).length : 0,
        sessionExists: !!req.session,
        isAuthenticated: !!req.session?.token,
        authCookiePresent: !!req.cookies?.auth_token,
        cookiesList: req.cookies ? Object.keys(req.cookies).join(', ') : 'No cookies'
      },
      database: {
        connected: false,
        version: null,
        canWrite: false,
        lastError: null
      }
    };
    
    // Tester la connexion à la base de données
    try {
      const client = await pool.connect();
      try {
        // Vérifier la connexion
        const res = await client.query('SELECT version(), current_user, current_database()');
        diagnosticInfo.database.connected = true;
        diagnosticInfo.database.version = res.rows[0].version;
        diagnosticInfo.database.user = res.rows[0].current_user;
        diagnosticInfo.database.name = res.rows[0].current_database;
        
        // Tester les permissions d'écriture
        try {
          await client.query(`
            CREATE TEMPORARY TABLE IF NOT EXISTS perm_test (id serial, test text);
            INSERT INTO perm_test (test) VALUES ('Diagnostic test');
            SELECT * FROM perm_test;
            DROP TABLE IF EXISTS perm_test;
          `);
          diagnosticInfo.database.canWrite = true;
        } catch (writeErr: any) {
          diagnosticInfo.database.canWrite = false;
          diagnosticInfo.database.lastError = {
            message: writeErr.message,
            code: writeErr.code,
            detail: writeErr.detail
          };
        }
      } finally {
        client.release();
      }
    } catch (err: any) {
      diagnosticInfo.database.lastError = {
        message: err.message,
        code: err.code,
        detail: err.detail
      };
    }
    
    // Ajouter des informations sur headers CORS pour le débogage
    diagnosticInfo.headers = {
      'access-control-allow-origin': res.getHeader('access-control-allow-origin'),
      'access-control-allow-credentials': res.getHeader('access-control-allow-credentials'),
      'vary': res.getHeader('vary')
    };
    
    return res.status(200).json(diagnosticInfo);
  });

  // Initialize database on startup
  await initializeDatabase();
  
  const httpServer = createServer(app);
  return httpServer;
}
