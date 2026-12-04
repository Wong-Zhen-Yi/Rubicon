from setuptools import find_namespace_packages, setup

setup(
    name="cli-anything-rubicon",
    version="0.1.0",
    description="CLI-Anything client for the Rubicon media server",
    python_requires=">=3.10",
    packages=find_namespace_packages(include=["cli_anything.*"]),
    install_requires=["click>=8", "prompt-toolkit>=3"],
    extras_require={"test": ["pytest>=8"]},
    package_data={"cli_anything.rubicon": ["README.md", "skills/SKILL.md", "tests/TEST.md"]},
    entry_points={
        "console_scripts": ["cli-anything-rubicon=cli_anything.rubicon.rubicon_cli:main"],
    },
)
