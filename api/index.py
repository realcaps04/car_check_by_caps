"""Vercel serverless entry — exposes the FastAPI app."""

from server import app  # noqa: F401  # Vercel looks for `app`
