const multer = require("multer");
const multerS3 = require("multer-s3");
const path = require("path");
const crypto = require("crypto");
const {
    S3Client,
    DeleteObjectCommand
} = require("@aws-sdk/client-s3");
const s3 = new S3Client({
    region: process.env.AWS_REGION,
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
});
const extensions = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov"
};
const uploadProjectMedia = multer({
    storage: multerS3({
        s3,
        bucket: process.env.AWS_BUCKET_NAME,
        contentType: multerS3.AUTO_CONTENT_TYPE,
        key: (req, file, callback) => {
            const filename =
                Date.now() + "-" +
                crypto.randomUUID() +
                extensions[file.mimetype];
            callback(
                null,
                `uploads/${filename}`
            );
        }
    }),
    limits: {
        files: 1,
        fileSize: 50 * 1024 * 1024
    },
    fileFilter: (req, file, callback) => {
        if (!extensions[file.mimetype]) {
            const error = new Error("Unsupported media format");
            error.status = 400;
            return callback(error);
        }
        callback(null, true);
    }
});

async function deleteProjectMedia(value) {
    if (!value) return;
    const filename = path.basename(
        String(value)
    );
    if (!filename || filename.includes("?")) {
        return;
    }
    await s3.send(
        new DeleteObjectCommand({
            Bucket: process.env.AWS_BUCKET_NAME,
            Key: `uploads/${filename}`
        })
    );
}

module.exports = {
    uploadProjectMedia,
    deleteProjectMedia
};