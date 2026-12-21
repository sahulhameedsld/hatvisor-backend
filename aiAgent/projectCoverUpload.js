const multer = require("multer");
const multerS3 = require("multer-s3");
const crypto = require("crypto");
const { S3Client } = require("@aws-sdk/client-s3");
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
    "image/webp": ".webp"
};
const uploadProjectCover = multer({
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
        fileSize: 10 * 1024 * 1024
    },
    fileFilter: (req, file, callback) => {
        if (!extensions[file.mimetype]) {
            const error = new Error(
                "Select a JPG, PNG or WEBP image"
            );
            error.status = 400;
            return callback(error);
        }
        callback(null, true);
    }
});

module.exports = {
    uploadProjectCover
};